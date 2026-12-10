import type { AstGroup, AstResponse, AstTimeSeg } from '../api/types';
import { getWorkTimeSegs } from './beatNavigation';

export interface TimestampRulerSyncOptions {
  /**
   * When false (default, used for automatic sync on save/edit), ONLY existing `#timestamp:` rows
   * are updated in-place — zero lines are inserted or removed and `@lN` references never shift.
   * When true (used strictly by the manual Ctrl+K command), groups lacking any `#timestamp:` row
   * have one inserted directly above `group.headLine`, with `@lN` references safely shifted.
   */
  insertMissing?: boolean;
}

export interface TimestampRulerSyncResult {
  text: string;
  changed: boolean;
  updatedLines: number;
  insertedLines: number;
  insertedAt1Based: number[];
  maxMeasures: number;
}

function isTimestampHead(head: string): boolean {
  return head.trim().toLowerCase().startsWith('#timestamp:');
}

function isLyricHeadHeuristic(head: string): boolean {
  const t = head.trim().toLowerCase();
  return t.startsWith('/*lyrics') || t === '*l' || t.startsWith('*l ') || t.startsWith('l:');
}

function splitMusicLine(rawLine: string): { head: string; music: string } | null {
  const idx = rawLine.indexOf('||');
  if (idx < 0) return null;
  return {
    head: rawLine.slice(0, idx),
    music: rawLine.slice(idx + 2),
  };
}

function segMeasureCols(seg: AstTimeSeg): number {
  if (seg.mcols > 0) return seg.mcols;
  const beats = seg.beats > 0 ? seg.beats : 4;
  const beatType = seg.beatType > 0 ? seg.beatType : 4;
  return Math.max(1, Math.round((16 * beats) / beatType));
}

function segBeatCols(seg: AstTimeSeg, mcols: number): number {
  const beats = seg.beats > 0 ? seg.beats : 4;
  const beatType = seg.beatType > 0 ? seg.beatType : 4;
  if (beats > 0 && mcols % beats === 0) {
    return Math.max(1, mcols / beats);
  }
  return Math.max(1, Math.round(16 / beatType));
}

/**
 * Generates an exact `#timestamp:` ruler string (the part strictly after `||`) aligned to
 * `segs` across all mid-score meter changes, matching `core/musicxml2tymp.c` & `beatNavigation.ts`.
 *
 * Idempotent: running again with `targetCols = body.length` yields the exact same string.
 */
export function buildTimestampRulerBody(
  segsInput: readonly AstTimeSeg[],
  targetCols: number
): { body: string; measureCount: number } {
  const segs: AstTimeSeg[] =
    segsInput.length > 0
      ? [...segsInput].sort((a, b) =>
          a.startCol !== b.startCol ? a.startCol - b.startCol : a.measureBase - b.measureBase
        )
      : [
          {
            work: 0,
            group: 0,
            startCol: 0,
            measureBase: 0,
            mcols: 16,
            beats: 4,
            beatType: 4,
            accu: 4,
            fifths: 0,
            isMinor: false,
            tempo: 120,
          },
        ];

  const minTarget = Math.max(1, Math.ceil(targetCols));
  let lastIdx = 0;
  for (let i = 0; i < segs.length; i++) {
    if (segs[i].startCol <= minTarget - 1) lastIdx = i;
    else break;
  }
  const lastSeg = segs[lastIdx];
  const lastOrigin = Math.min(lastSeg.startCol, minTarget - 1);
  const lastMcols = segMeasureCols(lastSeg);
  const relEnd = Math.max(0, minTarget - 1 - lastOrigin);
  let alignedEnd = lastOrigin + (Math.floor(relEnd / lastMcols) + 1) * lastMcols;

  const nextSeg = lastIdx + 1 < segs.length ? segs[lastIdx + 1] : null;
  if (nextSeg && nextSeg.startCol >= minTarget && nextSeg.startCol < alignedEnd) {
    alignedEnd = nextSeg.startCol;
  }

  const chars: string[] = new Array(alignedEnd);
  let segIdx = 0;
  let measureCount = 0;

  for (let c = 0; c < alignedEnd; c++) {
    while (segIdx + 1 < segs.length && segs[segIdx + 1].startCol <= c) {
      segIdx++;
    }
    const seg = segs[segIdx];
    const mcols = segMeasureCols(seg);
    const beatCols = segBeatCols(seg, mcols);
    const origin = segIdx === 0 && c < seg.startCol ? 0 : seg.startCol;
    const rel = c - origin;
    if (rel >= 0 && rel % mcols === 0) {
      chars[c] = '|';
      measureCount++;
    } else if (rel >= 0 && rel % beatCols === 0) {
      chars[c] = '.';
    } else {
      chars[c] = ' ';
    }
  }

  return { body: chars.join(''), measureCount };
}

function shiftAtLineRefs(lines: string[], insertedAt1Based: number): void {
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].includes('@l')) continue;
    lines[i] = lines[i].replace(/@l(\d+)/g, (full, numStr: string) => {
      const n = parseInt(numStr, 10);
      if (Number.isFinite(n) && n >= insertedAt1Based) {
        return `@l${n + 1}`;
      }
      return full;
    });
  }
}

/**
 * Synchronizes `#timestamp:` beat-indicator lines in `.tymp` source text against the authoritative
 * C99/WASM AST (`ast.groups`, `ast.rows`, `ast.timeSegs`).
 *
 * Guarantees:
 * - Excludes `lyric` rows when measuring content width (CJK lyrics are not 1/16 grid columns).
 * - Preserves at least the existing `#timestamp:` column width (never shrinks empty templates).
 * - Preserves original CRLF/LF line endings, trailing newline, and head alignment before `||`.
 * - With `insertMissing: false` (default), never adds or removes lines (zero `@lN` shift).
 */
export function syncTimestampRulers(
  content: string,
  ast: AstResponse | null,
  opts?: TimestampRulerSyncOptions
): TimestampRulerSyncResult {
  if (!content || !ast || !ast.groups || ast.groups.length === 0) {
    return {
      text: content,
      changed: false,
      updatedLines: 0,
      insertedLines: 0,
      insertedAt1Based: [],
      maxMeasures: 0,
    };
  }

  const insertMissing = Boolean(opts?.insertMissing);
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const hasTrailingNewline = content.endsWith('\n');
  const normalized = content.replace(/\r\n/g, '\n');
  const lines = hasTrailingNewline ? normalized.slice(0, -1).split('\n') : normalized.split('\n');

  const lyricLines = new Set<number>();
  const timestampLinesByGroup = new Map<number, Set<number>>();
  for (const r of ast.rows ?? []) {
    if (r.role === 'lyric') lyricLines.add(r.line);
    if (r.role === 'timestamp' && r.groupIdx >= 0) {
      let set = timestampLinesByGroup.get(r.groupIdx);
      if (!set) {
        set = new Set<number>();
        timestampLinesByGroup.set(r.groupIdx, set);
      }
      set.add(r.line);
    }
  }
  for (const v of ast.voices ?? []) {
    for (const ln of v.lyricLines ?? []) {
      if (ln > 0) lyricLines.add(ln);
    }
  }

  // Track which line ranges belong to groups so we don't accidentally attribute a prior group's
  // tail `#timestamp:` to the next group's headLine - 1.
  const lineInSomeGroup = (ln: number, excludeGroup: AstGroup): boolean =>
    ast.groups.some((other) => other !== excludeGroup && ln >= other.headLine && ln <= other.tailLine);

  let updatedLines = 0;
  let maxMeasures = 0;
  const missingInsertions: { beforeLine1Based: number; lineText: string }[] = [];

  for (const g of ast.groups) {
    const startLn = Math.max(1, g.headLine);
    const endLn = Math.min(lines.length, g.tailLine);
    if (startLn > endLn) continue;

    const tsLineSet = new Set<number>(timestampLinesByGroup.get(g.index) ?? []);
    // Check immediately preceding line above `{`
    if (startLn > 1 && !lineInSomeGroup(startLn - 1, g)) {
      const prevSplit = splitMusicLine(lines[startLn - 2]);
      if (prevSplit && isTimestampHead(prevSplit.head)) {
        tsLineSet.add(startLn - 1);
      }
    }
    // Check all lines inside `[headLine .. tailLine]`
    for (let ln = startLn; ln <= endLn; ln++) {
      const sp = splitMusicLine(lines[ln - 1]);
      if (sp && isTimestampHead(sp.head)) {
        tsLineSet.add(ln);
      }
    }

    if (tsLineSet.size === 0 && !insertMissing) {
      continue;
    }

    let maxContentCol = 0;
    for (let ln = startLn; ln <= endLn; ln++) {
      if (tsLineSet.has(ln) || lyricLines.has(ln)) continue;
      const sp = splitMusicLine(lines[ln - 1]);
      if (!sp) continue;
      if (isLyricHeadHeuristic(sp.head)) continue;
      const trimmedLen = sp.music.replace(/\s+$/, '').length;
      if (trimmedLen > maxContentCol) {
        maxContentCol = trimmedLen;
      }
    }

    let existingTsCols = 0;
    for (const ln of tsLineSet) {
      if (ln < 1 || ln > lines.length) continue;
      const sp = splitMusicLine(lines[ln - 1]);
      if (!sp) continue;
      if (sp.music.length > existingTsCols) {
        existingTsCols = sp.music.length;
      }
    }

    const workSegs = getWorkTimeSegs(ast, g.work);
    const targetCols = Math.max(maxContentCol, existingTsCols);
    if (targetCols <= 0 && !insertMissing) continue;

    const { body: rulerBody, measureCount } = buildTimestampRulerBody(
      workSegs,
      Math.max(1, targetCols)
    );
    if (measureCount > maxMeasures) maxMeasures = measureCount;

    if (tsLineSet.size > 0) {
      for (const ln of tsLineSet) {
        if (ln < 1 || ln > lines.length) continue;
        const sp = splitMusicLine(lines[ln - 1]);
        if (!sp) continue;
        const nextLine = `${sp.head}||${rulerBody}`;
        if (nextLine !== lines[ln - 1]) {
          lines[ln - 1] = nextLine;
          updatedLines++;
        }
      }
    } else if (insertMissing) {
      const headSplit = splitMusicLine(lines[startLn - 1]);
      const headWidth = Math.max('#timestamp:'.length, headSplit ? headSplit.head.length : 64);
      const tsHead = '#timestamp:'.padEnd(headWidth, ' ');
      missingInsertions.push({
        beforeLine1Based: startLn,
        lineText: `${tsHead}||${rulerBody}`,
      });
    }
  }

  // Apply optional manual insertions bottom-up so earlier indices remain valid and @lN refs shift accurately.
  const insertedAt1Based: number[] = [];
  if (missingInsertions.length > 0) {
    missingInsertions.sort((a, b) => b.beforeLine1Based - a.beforeLine1Based);
    for (const ins of missingInsertions) {
      lines.splice(ins.beforeLine1Based - 1, 0, ins.lineText);
      shiftAtLineRefs(lines, ins.beforeLine1Based);
      insertedAt1Based.push(ins.beforeLine1Based);
    }
    insertedAt1Based.sort((a, b) => a - b);
  }

  const changed = updatedLines > 0 || insertedAt1Based.length > 0;
  if (!changed) {
    return {
      text: content,
      changed: false,
      updatedLines: 0,
      insertedLines: 0,
      insertedAt1Based: [],
      maxMeasures,
    };
  }

  const outText = lines.join(eol) + (hasTrailingNewline ? eol : '');
  return {
    text: outText,
    changed: outText !== content,
    updatedLines,
    insertedLines: insertedAt1Based.length,
    insertedAt1Based,
    maxMeasures,
  };
}
