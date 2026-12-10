import type { AstResponse, SparseLyricDraft } from '../api/types';
import { isAuxSym, isBareBelowAuxLine, noteSourceCol } from './auxTransaction';
import {
  detectHeadWidth,
  formatHeadMusic,
  musicCharAt,
  splitDocLines,
  splitHeadMusic,
  type Caret,
  type DocOp,
  type Transaction,
} from './documentModel';
import { tokenizeLyricLine } from './lyricTokenizer';

export interface DeleteRange {
  line: number;
  colStart: number;
  colEnd: number;
}

export interface GridDeleteOpts {
  kind: 'backspace' | 'delete' | 'ripple-backspace';
  ranges: DeleteRange[];
  prevCaret: Caret;
  nextCaret: Caret;
  cascadeDelete: boolean;
  currentDrafts?: SparseLyricDraft[];
  label?: string;
}

export interface GridDeleteResult {
  tx: Transaction;
  nextDrafts: SparseLyricDraft[];
  removedAuxCount: number;
  removedLyricCount: number;
  shiftedAuxCount: number;
  preservedPipeCollision: boolean;
}

function isInsidePipeSpans(spans: readonly [number, number][], col: number): boolean {
  return spans.some(([s, e]) => col >= s && col < e);
}

/**
 * Safely shifts bare single-note aux modifier symbols (`.`, `'`, `*`, `+`, `-`, `~`) left across
 * one or more deleted column intervals (supplied sorted descending by `colStart`), while locking
 * all `pipeSpans` (e.g. `|vb120`, `|s7`, `|rit.`, `|7/8`, `|@[3-]`, `\...\`) and non-aux text
 * (e.g. `<`, `>`) strictly in place at their original musical columns.
 */
export function rippleShiftAuxMusicLeft(
  rawMusic: string,
  pipeSpans: readonly [number, number][],
  rangesDesc: readonly { colStart: number; colEnd: number }[]
): {
  nextMusic: string;
  shiftedCount: number;
  droppedCount: number;
  preservedPipeCollision: boolean;
} {
  if (!rawMusic || rangesDesc.length === 0) {
    return { nextMusic: rawMusic, shiftedCount: 0, droppedCount: 0, preservedPipeCollision: false };
  }

  let buf = Array.from(rawMusic);
  const protectedMask = new Array<boolean>(buf.length).fill(false);
  for (const [ps, pe] of pipeSpans) {
    const lo = Math.max(0, ps);
    const hi = Math.min(buf.length, pe);
    for (let c = lo; c < hi; c++) protectedMask[c] = true;
  }
  for (let c = 0; c < buf.length; c++) {
    const ch = buf[c];
    if (ch !== ' ' && ch !== '\t' && !isAuxSym(ch)) {
      protectedMask[c] = true;
    }
  }

  let shiftedCount = 0;
  let droppedCount = 0;
  let preservedPipeCollision = false;

  for (const r of rangesDesc) {
    const delStart = Math.max(0, r.colStart);
    const delEnd = Math.max(delStart, r.colEnd);
    const delLen = delEnd - delStart;
    if (delLen <= 0 || delStart >= buf.length) continue;

    // Extract all currently movable bare aux marks outside protected spans
    const movable: { col: number; ch: string }[] = [];
    for (let c = 0; c < buf.length; c++) {
      if (!protectedMask[c] && isAuxSym(buf[c])) {
        movable.push({ col: c, ch: buf[c] });
        buf[c] = ' ';
      }
    }

    for (const m of movable) {
      if (m.col < delStart) {
        buf[m.col] = m.ch;
      } else if (m.col < delEnd) {
        droppedCount++;
      } else {
        const dst = m.col - delLen;
        if (dst >= 0 && dst < buf.length && !protectedMask[dst] && buf[dst] === ' ') {
          buf[dst] = m.ch;
          shiftedCount++;
        } else {
          preservedPipeCollision = true;
        }
      }
    }
  }

  // Trim trailing spaces introduced by shifting left, never trimming past the last non-space
  let end = buf.length;
  while (end > 0 && buf[end - 1] === ' ') end--;
  const origTrimEnd = rawMusic.trimEnd().length;
  const keepLen = Math.max(end, Math.min(rawMusic.length, origTrimEnd));
  const nextMusic = buf.slice(0, keepLen).join('').replace(/[ ]+$/, (m) => {
    // Preserve exact original trailing padding only when content didn't shrink past it
    return end === 0 ? '' : m.slice(0, Math.max(0, Math.min(m.length, rawMusic.length - end)));
  });
  const finalMusic = end === 0 ? '' : nextMusic;
  return {
    nextMusic: finalMusic,
    shiftedCount,
    droppedCount,
    preservedPipeCollision,
  };
}

/**
 * Deletes one or more lyric slots (0-based effective syllable indices) from a lyric row's
 * music zone, operating strictly inside `*l|"..."` quotes in control mode (preserving external
 * `|mf`, `|vb120`, `< <` directives byte-for-byte) and skipping any directive tokens in bare mode.
 */
export function removeLyricSlotsFromMusic(
  music: string,
  slots: readonly number[]
): { nextMusic: string; removedCount: number } {
  if (!music || slots.length === 0) return { nextMusic: music, removedCount: 0 };
  const tokLine = tokenizeLyricLine(music);
  if (tokLine.tokens.length === 0) return { nextMusic: music, removedCount: 0 };

  const uniqueDesc = [...new Set(slots.filter((s) => s >= 0))].sort((a, b) => b - a);
  let nextMusic = music;
  let removedCount = 0;

  for (const slot of uniqueDesc) {
    const sp = tokLine.tokens[slot];
    if (!sp) continue;
    // Extra safety guard on bare lyric lines: never remove `|dir` / `\dir` / `<` / `>` tokens
    if (tokLine.mode === 'bare' && /^[|\\<>]/.test(sp.text)) continue;

    let ds = sp.startOffset;
    let de = sp.endOffset;
    // Remove at most one redundant adjacent space without touching surrounding quote delimiters
    if (
      de < nextMusic.length &&
      nextMusic[de] === ' ' &&
      (ds === 0 || nextMusic[ds - 1] === ' ' || nextMusic[ds - 1] === '"')
    ) {
      de++;
    } else if (
      ds > 0 &&
      nextMusic[ds - 1] === ' ' &&
      (de >= nextMusic.length || nextMusic[de] === '"')
    ) {
      ds--;
    }

    nextMusic = nextMusic.slice(0, ds) + nextMusic.slice(de);
    removedCount++;
  }

  return { nextMusic, removedCount };
}

/**
 * Unified atomic delete transaction builder for EDIT mode:
 * - `backspace` / `delete`: column-preserving space overwrite; when `cascadeDelete` is true,
 *   also clears note-owned bare aux symbols (never `pipeSpans` like `|vb120`/`|s7`) and removes
 *   the deleted note's lyric syllable(s) from the voice's own lyric line & sparse drafts.
 * - `ripple-backspace` (`Shift+Backspace`): excises deleted column range(s) pulling subsequent
 *   content left; on numeric voice lines, synchronously pulls owned bare aux rows left while
 *   locking `pipeSpans` in place, and (when `cascadeDelete` is true) removes deleted notes' lyrics.
 */
export function buildGridDeleteTx(
  text: string,
  ast: AstResponse,
  opts: GridDeleteOpts
): GridDeleteResult {
  const { lines } = splitDocLines(text);
  const headWidth = ast.headWidth > 0 ? ast.headWidth : detectHeadWidth(lines);
  const currentDrafts = opts.currentDrafts ?? [];
  let nextDrafts = [...currentDrafts];

  const byLine = new Map<number, DeleteRange[]>();
  for (const r of opts.ranges) {
    if (r.colEnd <= r.colStart) continue;
    const arr = byLine.get(r.line);
    if (arr) arr.push(r);
    else byLine.set(r.line, [r]);
  }
  const explicitLines = new Set(byLine.keys());

  const ops: DocOp[] = [];
  let removedAuxCount = 0;
  let removedLyricCount = 0;
  let shiftedAuxCount = 0;
  let preservedPipeCollision = false;

  for (const [lineNo, rawRanges] of byLine.entries()) {
    // Normalize and merge overlapping ranges on this line, then process right-to-left
    const sortedAsc = [...rawRanges].sort((a, b) => a.colStart - b.colStart || a.colEnd - b.colEnd);
    const merged: DeleteRange[] = [];
    for (const r of sortedAsc) {
      const prev = merged[merged.length - 1];
      if (prev && r.colStart <= prev.colEnd) {
        prev.colEnd = Math.max(prev.colEnd, r.colEnd);
      } else {
        merged.push({ ...r });
      }
    }
    const rangesDesc = merged.slice().reverse();
    const { music: lineMusic } = splitHeadMusic(lines[lineNo - 1] ?? '');

    // 1) Primary line ops
    for (const r of rangesDesc) {
      const delLen = r.colEnd - r.colStart;
      if (opts.kind === 'ripple-backspace') {
        if (r.colStart < lineMusic.length) {
          ops.push({
            kind: 'splice_music',
            line: lineNo,
            start: r.colStart,
            deleteCount: delLen,
            insert: '',
            headWidth,
          });
        }
      } else {
        ops.push({
          kind: 'splice_music',
          line: lineNo,
          start: r.colStart,
          deleteCount: delLen,
          insert: ' '.repeat(delLen),
          headWidth,
        });
      }
    }

    const voice = ast.voices.find((v) => v.line === lineNo);
    if (!voice) continue;

    // 2) Identify direct pitched notes being deleted on this voice line
    const deletedNotes = voice.notes.filter((n) => {
      if (n.isRest || n.isChord || n.originKind !== 0) return false;
      const sc = noteSourceCol(n);
      if (sc < 0) return false;
      return merged.some((r) => sc >= r.colStart && sc < r.colEnd);
    });
    const deletedNoteCols = [...new Set(deletedNotes.map((n) => noteSourceCol(n)).filter((c) => c >= 0))];
    const deletedLyricSlots = [...new Set(deletedNotes.map((n) => n.lyricSlot).filter((s) => s >= 0))].sort(
      (a, b) => b - a
    );

    // 3) Owned bare aux rows (above + bare-capable below)
    const ownedAuxLines = [
      ...new Set([
        ...(voice.auxAboveLines ?? []),
        ...(voice.auxBelowLines ?? []).filter((ln) => isBareBelowAuxLine(ast, voice, ln)),
      ]),
    ].filter((ln) => !explicitLines.has(ln));

    if (opts.kind === 'ripple-backspace') {
      for (const auxLine of ownedAuxLines) {
        const rawLine = lines[auxLine - 1];
        if (rawLine === undefined) continue;
        const { head, hasBar, music: auxMusic } = splitHeadMusic(rawLine);
        const rowInfo = ast.rows.find((r) => r.line === auxLine);
        const pipeSpans = rowInfo?.pipeSpans ?? [];
        const res = rippleShiftAuxMusicLeft(auxMusic, pipeSpans, rangesDesc);
        shiftedAuxCount += res.shiftedCount;
        removedAuxCount += res.droppedCount;
        if (res.preservedPipeCollision) preservedPipeCollision = true;
        if (res.nextMusic !== auxMusic) {
          ops.push({
            kind: 'set_line',
            line: auxLine,
            text: formatHeadMusic(head, res.nextMusic, hasBar, headWidth),
          });
        }
      }
    } else if (opts.cascadeDelete && deletedNoteCols.length > 0) {
      for (const auxLine of ownedAuxLines) {
        const rowInfo = ast.rows.find((r) => r.line === auxLine);
        const pipeSpans = rowInfo?.pipeSpans ?? [];
        for (const sc of deletedNoteCols) {
          if (isInsidePipeSpans(pipeSpans, sc)) continue;
          const ch = musicCharAt(lines, auxLine, sc);
          if (isAuxSym(ch)) {
            ops.push({
              kind: 'set_music_char',
              line: auxLine,
              col: sc,
              char: ' ',
              headWidth,
            });
            removedAuxCount++;
          }
        }
      }
    }

    // 4) Owned lyric row & sparse lyric drafts (only when cascadeDelete is enabled)
    if (opts.cascadeDelete && !voice.isAccomp && deletedLyricSlots.length > 0) {
      const lyricLine = voice.lyricLines[0] ?? -1;
      if (lyricLine > 0 && !explicitLines.has(lyricLine)) {
        const rawLine = lines[lyricLine - 1];
        if (rawLine !== undefined) {
          const { head, hasBar, music: lyrMusic } = splitHeadMusic(rawLine);
          const lyrRes = removeLyricSlotsFromMusic(lyrMusic, deletedLyricSlots);
          if (lyrRes.removedCount > 0 && lyrRes.nextMusic !== lyrMusic) {
            removedLyricCount += lyrRes.removedCount;
            ops.push({
              kind: 'set_line',
              line: lyricLine,
              text: formatHeadMusic(head, lyrRes.nextMusic, hasBar, headWidth),
            });
          }
        }
      }

      // Sync sparse lyric drafts for this voice: remove deleted slots and decrement subsequent slots
      const deletedSet = new Set(deletedLyricSlots);
      nextDrafts = nextDrafts
        .filter((d) => !(d.voiceLine === voice.line && deletedSet.has(d.slot)))
        .map((d) => {
          if (d.voiceLine !== voice.line) return d;
          let shift = 0;
          for (const ds of deletedLyricSlots) {
            if (ds < d.slot) shift++;
          }
          return shift > 0 ? { ...d, slot: d.slot - shift } : d;
        });
    }
  }

  const defaultLabel =
    opts.kind === 'ripple-backspace'
      ? '退格前移'
      : opts.kind === 'delete'
        ? '清空列'
        : '退格删除';

  return {
    tx: {
      label: opts.label ?? defaultLabel,
      ops,
      prevCaret: opts.prevCaret,
      nextCaret: opts.nextCaret,
    },
    nextDrafts,
    removedAuxCount,
    removedLyricCount,
    shiftedAuxCount,
    preservedPipeCollision,
  };
}
