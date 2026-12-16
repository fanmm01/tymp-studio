import type { AstResponse, SparseLyricDraft } from '../api/types';
import {
  buildLineRefShiftOps,
  detectHeadWidth,
  splitDocLines,
  splitHeadMusic,
  type DocOp,
  type Transaction,
} from './documentModel';
import { displayWidth, splitIncomingLyric, tokenizeLyricLine } from './lyricTokenizer';

export interface SetNoteLyricOpts {
  voiceLine: number; // 1-based physical line of numeric voice
  targetSlot: number; // 0-based effective lyric slot (!isRest && !isChord && !noLyric)
  targetCol: number; // 0-based column of target note for visual spacing
  input: string; // single Hanzi / English word / "-" / phrase
  mode: 'overwrite' | 'ripple-insert' | 'delete';
  gapStrategy: 'extend-dash' | 'draft-sidecar';
}

export interface LyricTxResult {
  tx: Transaction | null;
  savedAsDraft?: SparseLyricDraft;
  flushedDraftCount: number;
  nextDrafts: SparseLyricDraft[];
  notice?: string;
}

function needsControlWrap(music: string, firstToken: string): boolean {
  if (/[|<>&]/.test(music)) return true;
  if (/^[0-9]/.test(firstToken)) return true;
  if (/[|<>&]/.test(firstToken)) return true;
  return false;
}

function isAsciiToken(tok: string): boolean {
  return tok.length > 0 && (tok.codePointAt(0) ?? 0) < 0x80;
}

function joinWithSpacing(prev: string, tok: string): string {
  if (!prev) return tok;
  const last = prev[prev.length - 1];
  if (last === ' ' || last === '\t') return prev + tok;
  if (tok === '-' || prev.endsWith('-') || isAsciiToken(tok) || (last.codePointAt(0) ?? 0) < 0x80) {
    return prev + ' ' + tok;
  }
  return prev + tok;
}

/**
 * Phase A zero-core-change atomic lyric transaction builder.
 * Edits exact `[startOffset, endOffset)` slices inside existing bare or `*l|"..."` lyric lines,
 * preserving external `|mf` / `<  <` direction marks byte-for-byte, auto-creating `/*lyrics* /||`
 * with atomic `@lN` renumbering when missing, and supporting `.tympproj.json` sparse draft sidecar.
 */
export function buildSetNoteLyricTx(
  text: string,
  ast: AstResponse,
  opts: SetNoteLyricOpts,
  currentDrafts: SparseLyricDraft[] = []
): LyricTxResult {
  const voice = ast.voices.find((v) => v.line === opts.voiceLine);
  if (!voice) {
    return { tx: null, flushedDraftCount: 0, nextDrafts: currentDrafts, notice: '未找到目标声部' };
  }
  if (voice.isAccomp) {
    return {
      tx: null,
      flushedDraftCount: 0,
      nextDrafts: currentDrafts,
      notice: '伴奏声部不附着歌词（rule_0_3.txt:20）',
    };
  }
  if (opts.targetSlot < 0) {
    return {
      tx: null,
      flushedDraftCount: 0,
      nextDrafts: currentDrafts,
      notice: '休止符、和弦续音或大跨度括号音不分配歌词',
    };
  }

  const { lines } = splitDocLines(text);
  const headWidth = ast.headWidth > 0 ? ast.headWidth : detectHeadWidth(lines);
  let lyricLine = voice.lyricLines[0] ?? -1;
  const existingMusic = lyricLine > 0 ? splitHeadMusic(lines[lyricLine - 1] ?? '').music : '';
  const tokLine = tokenizeLyricLine(existingMusic);
  const tokens = tokLine.tokens;

  const incoming = opts.mode === 'delete' ? [] : splitIncomingLyric(opts.input);

  // Sparse gap check when typing past end with NO preceding lyrics in this voice
  if (
    opts.mode !== 'delete' &&
    opts.targetSlot > tokens.length &&
    tokens.length === 0 &&
    opts.gapStrategy === 'draft-sidecar'
  ) {
    const nextDrafts = currentDrafts.filter(
      (d) => !(d.voiceLine === opts.voiceLine && d.slot === opts.targetSlot)
    );
    const draft: SparseLyricDraft = {
      voiceLine: opts.voiceLine,
      slot: opts.targetSlot,
      col: opts.targetCol,
      text: incoming.join(' ') || opts.input.trim(),
    };
    if (draft.text) nextDrafts.push(draft);
    return {
      tx: null,
      savedAsDraft: draft,
      flushedDraftCount: 0,
      nextDrafts,
      notice: `前置 ${opts.targetSlot} 个音尚无歌词，已暂存草稿层（补齐前音后自动写入 .tymp）`,
    };
  }

  const ops: DocOp[] = [];
  let insertedAt = -1;
  if (lyricLine < 0) {
    if (opts.mode === 'delete' || incoming.length === 0) {
      return { tx: null, flushedDraftCount: 0, nextDrafts: currentDrafts };
    }
    const anchor = Math.max(opts.voiceLine, ...(voice.auxBelowLines.length ? voice.auxBelowLines : [opts.voiceLine]));
    insertedAt = anchor + 1;
    ops.push(...buildLineRefShiftOps(lines, insertedAt, +1));
    const hasBars = lines.some((l) => l.includes('||'));
    const head = '/*lyrics*/'.padEnd(headWidth, ' ');
    ops.push({ kind: 'insert_line', line: insertedAt, text: hasBars ? head + '||' : '/*lyrics*/ ' });
    lyricLine = insertedAt;
  }

  // Compute updated `music` string preserving *l|"..." external directives byte-for-byte
  let nextMusic = existingMusic;
  const targetDrafts = currentDrafts.filter((d) => d.voiceLine === opts.voiceLine);
  const otherDrafts = currentDrafts.filter((d) => d.voiceLine !== opts.voiceLine);
  let remainingDrafts = targetDrafts.filter((d) => d.slot !== opts.targetSlot);
  let flushed = 0;

  if (opts.mode === 'delete') {
    const sp = tokens[opts.targetSlot];
    if (!sp) return { tx: null, flushedDraftCount: 0, nextDrafts: [...otherDrafts, ...remainingDrafts] };
    // Clean optional single adjacent space if ASCII
    let ds = sp.startOffset;
    let de = sp.endOffset;
    if (de < nextMusic.length && nextMusic[de] === ' ' && (ds === 0 || nextMusic[ds - 1] === ' ')) de++;
    nextMusic = nextMusic.slice(0, ds) + nextMusic.slice(de);
  } else if (incoming.length === 0) {
    return { tx: null, flushedDraftCount: 0, nextDrafts: currentDrafts };
  } else if (opts.mode === 'overwrite' && incoming.length === 1 && opts.targetSlot < tokens.length) {
    // Minimal byte-level slice replacement — leaves *l|"..." surrounding |mf & spacing untouched!
    const sp = tokens[opts.targetSlot];
    const rep = incoming[0];
    const needLeftSpace =
      sp.startOffset > 0 &&
      nextMusic[sp.startOffset - 1] !== ' ' &&
      nextMusic[sp.startOffset - 1] !== '"' &&
      (isAsciiToken(rep) || rep === '-');
    const needRightSpace =
      sp.endOffset < nextMusic.length &&
      nextMusic[sp.endOffset] !== ' ' &&
      nextMusic[sp.endOffset] !== '"' &&
      (isAsciiToken(rep) || rep === '-');
    const piece = (needLeftSpace ? ' ' : '') + rep + (needRightSpace ? ' ' : '');
    nextMusic = nextMusic.slice(0, sp.startOffset) + piece + nextMusic.slice(sp.endOffset);
  } else if (opts.mode === 'ripple-insert' && opts.targetSlot < tokens.length) {
    const sp = tokens[opts.targetSlot];
    let ins = '';
    for (const tk of incoming) ins = joinWithSpacing(ins, tk);
    const needSpaceAfter = isAsciiToken(ins[ins.length - 1] ?? '') || isAsciiToken(sp.text) || ins.endsWith('-') || sp.text === '-';
    const needSpaceBefore =
      sp.startOffset > 0 &&
      nextMusic[sp.startOffset - 1] !== ' ' &&
      nextMusic[sp.startOffset - 1] !== '"' &&
      (isAsciiToken(ins) || ins.startsWith('-'));
    nextMusic =
      nextMusic.slice(0, sp.startOffset) +
      (needSpaceBefore ? ' ' : '') +
      ins +
      (needSpaceAfter ? ' ' : '') +
      nextMusic.slice(sp.startOffset);
  } else if (opts.targetSlot < tokens.length) {
    // Multi-token overwrite starting at targetSlot (replaces slots [targetSlot .. targetSlot+m-1])
    const endSlot = Math.min(tokens.length - 1, opts.targetSlot + incoming.length - 1);
    const first = tokens[opts.targetSlot];
    const last = tokens[endSlot];
    if (first.segmentIdx === last.segmentIdx) {
      let rep = '';
      for (const tk of incoming) rep = joinWithSpacing(rep, tk);
      const firstIn = incoming[0] ?? '';
      const lastIn = incoming[incoming.length - 1] ?? '';
      const needLeftSpace =
        first.startOffset > 0 &&
        nextMusic[first.startOffset - 1] !== ' ' &&
        nextMusic[first.startOffset - 1] !== '"' &&
        (isAsciiToken(firstIn) || firstIn === '-');
      const needRightSpace =
        last.endOffset < nextMusic.length &&
        nextMusic[last.endOffset] !== ' ' &&
        nextMusic[last.endOffset] !== '"' &&
        (isAsciiToken(lastIn) || lastIn === '-');
      const piece = (needLeftSpace ? ' ' : '') + rep + (needRightSpace ? ' ' : '');
      nextMusic = nextMusic.slice(0, first.startOffset) + piece + nextMusic.slice(last.endOffset);
    } else {
      // Replace one by one from right to left across *l|"..." segments to keep external |mf intact!
      const limit = Math.min(incoming.length, tokens.length - opts.targetSlot);
      for (let k = limit - 1; k >= 0; k--) {
        const sp = tokens[opts.targetSlot + k];
        const rep = incoming[k];
        const needLeftSpace =
          sp.startOffset > 0 &&
          nextMusic[sp.startOffset - 1] !== ' ' &&
          nextMusic[sp.startOffset - 1] !== '"' &&
          (isAsciiToken(rep) || rep === '-');
        const needRightSpace =
          sp.endOffset < nextMusic.length &&
          nextMusic[sp.endOffset] !== ' ' &&
          nextMusic[sp.endOffset] !== '"' &&
          (isAsciiToken(rep) || rep === '-');
        const piece = (needLeftSpace ? ' ' : '') + rep + (needRightSpace ? ' ' : '');
        nextMusic = nextMusic.slice(0, sp.startOffset) + piece + nextMusic.slice(sp.endOffset);
      }
      if (incoming.length > limit) {
        const seg = tokLine.segments[tokLine.segments.length - 1];
        const extra = incoming.slice(limit).reduce(joinWithSpacing, '');
        const delta = nextMusic.length - existingMusic.length;
        const pos = seg.contentEnd + delta;
        const sep = pos > 0 && nextMusic[pos - 1] !== ' ' && nextMusic[pos - 1] !== '"' && (isAsciiToken(extra) || extra.startsWith('-')) ? ' ' : '';
        nextMusic = nextMusic.slice(0, pos) + sep + extra + nextMusic.slice(pos);
      }
    }
  } else {
    // Appending at or past current end of tokens
    const gap = opts.targetSlot - tokens.length;
    const toAppend: string[] = [];
    for (let g = 0; g < gap; g++) toAppend.push('-');
    toAppend.push(...incoming);

    // Check if any sparse sidecar drafts are now contiguous right after the appended tokens!
    let nextEndSlot = tokens.length + toAppend.length;
    remainingDrafts.sort((a, b) => a.slot - b.slot);
    const stillPending: SparseLyricDraft[] = [];
    for (const d of remainingDrafts) {
      if (d.slot === nextEndSlot) {
        const dToks = splitIncomingLyric(d.text);
        toAppend.push(...dToks);
        nextEndSlot += dToks.length;
        flushed++;
      } else {
        stillPending.push(d);
      }
    }
    remainingDrafts = stillPending;

    const lastSeg = tokLine.segments[tokLine.segments.length - 1];
    if (tokLine.mode === 'control') {
      const before = nextMusic.slice(0, lastSeg.contentEnd);
      const after = nextMusic.slice(lastSeg.contentEnd);
      let chunk = before;
      for (const tk of toAppend) chunk = joinWithSpacing(chunk, tk);
      nextMusic = chunk + after;
    } else {
      // Bare line: add visual column-alignment spaces up to targetCol when appending a single new slot
      let chunk = nextMusic;
      if (gap === 0 && opts.targetCol > 0) {
        const curW = displayWidth(chunk);
        if (opts.targetCol > curW) {
          chunk += ' '.repeat(Math.min(opts.targetCol - curW, 32));
        }
      }
      for (const tk of toAppend) chunk = joinWithSpacing(chunk, tk);
      // Upgrade bare line to *l|"..." automatically if containing '|', '<', '>' or leading digit
      const firstTok = tokens[0]?.text ?? toAppend[0] ?? '';
      if (needsControlWrap(existingMusic, firstTok)) {
        // Keep trailing/leading |tokens intact outside quotes when migrating simple line
        nextMusic = `*l|"${chunk.trim()}"`;
      } else {
        nextMusic = chunk;
      }
    }
  }

  // Also preserve head when replacing lyricLine
  const hasBars = lines.some((l) => l.includes('||'));
  const origHead = insertedAt > 0 ? '/*lyrics*/'.padEnd(headWidth, ' ') : splitHeadMusic(lines[lyricLine - 1] ?? '').head;
  const finalLine = hasBars
    ? (origHead.length < headWidth ? origHead + ' '.repeat(headWidth - origHead.length) : origHead) + '||' + nextMusic
    : origHead + nextMusic;

  ops.push({ kind: 'set_line', line: lyricLine, text: finalLine });

  // Shift stored draft line numbers if a new line was inserted above any other voice's drafts
  const adjustedOthers = insertedAt > 0
    ? otherDrafts.map((d) => (d.voiceLine >= insertedAt ? { ...d, voiceLine: d.voiceLine + 1 } : d))
    : otherDrafts;

  let notice: string | undefined;
  if (flushed > 0) notice = `已写入歌词并自动合并 ${flushed} 条暂存草稿`;
  else if (opts.targetSlot > tokens.length && tokens.length === 0 && opts.gapStrategy === 'extend-dash')
    notice = `前方无词，已补 ${opts.targetSlot} 个 '-' 延音占位`;

  return {
    tx: {
      label: `Lyric slot ${opts.targetSlot} at L${opts.voiceLine}`,
      ops,
      prevCaret: { line: opts.voiceLine, col: opts.targetCol },
      nextCaret: { line: opts.voiceLine, col: opts.targetCol },
      toast: notice,
    },
    flushedDraftCount: flushed,
    nextDrafts: [...adjustedOthers, ...remainingDrafts],
    notice,
  };
}

export interface InlineLyricCommitOpts {
  voiceLine: number;
  lyricLine: number; // -1 if voice has no lyric line yet
  mode: 'bare' | 'control';
  contentStart: number;
  contentEnd: number;
  nextSegmentText: string;
  returnCaret: { line: number; col: number };
}

/**
 * Commits direct inline text editing on a voice's lyric strip as a single atomic Undo transaction.
 * - For `control` (`*l|"..."`) lines, replaces ONLY `[contentStart, contentEnd)` so external `|mf` / `< <`
 *   directives and adjacent `*l` segments remain byte-for-byte untouched.
 * - For voices without an existing lyric line, atomically inserts `/*lyrics* /||` right beneath the voice
 *   (and any `auxBelowLines`) and shifts `@lN` / `@lN^±M` line references by +1.
 * - Auto-wraps bare text in `*l|"..."` if it contains `|<>&` or starts with a digit.
 * - Returns `tx: null` when unchanged or dismissing an empty newly-opened lyric line.
 */
export function buildInlineLyricCommitTx(
  text: string,
  ast: AstResponse,
  opts: InlineLyricCommitOpts
): { tx: Transaction | null; sanitizedQuotes: boolean; notice?: string } {
  const voice = ast.voices.find((v) => v.line === opts.voiceLine);
  if (!voice) return { tx: null, sanitizedQuotes: false };
  if (voice.isAccomp) {
    return { tx: null, sanitizedQuotes: false, notice: '伴奏声部不附着歌词（rule_0_3.txt:20）' };
  }

  const { lines } = splitDocLines(text);
  const headWidth = ast.headWidth > 0 ? ast.headWidth : detectHeadWidth(lines);
  const hasBars = lines.some((l) => l.includes('||'));
  const sanitizedQuotes = opts.mode === 'control' && opts.nextSegmentText.includes('"');
  const cleanText = sanitizedQuotes ? opts.nextSegmentText.replace(/"/g, '”') : opts.nextSegmentText;

  const ops: DocOp[] = [];
  if (opts.lyricLine < 0) {
    if (!cleanText.trim()) return { tx: null, sanitizedQuotes: false };
    const anchor = Math.max(opts.voiceLine, ...(voice.auxBelowLines.length ? voice.auxBelowLines : [opts.voiceLine]));
    const insertedAt = anchor + 1;
    ops.push(...buildLineRefShiftOps(lines, insertedAt, +1));
    const head = '/*lyrics*/'.padEnd(headWidth, ' ');
    const firstTok = splitIncomingLyric(cleanText)[0] ?? '';
    const wrapped = needsControlWrap(cleanText, firstTok)
      ? `*l|"${cleanText.replace(/"/g, '”')}"`
      : cleanText;
    const newLine = hasBars ? `${head}||${wrapped}` : `/*lyrics*/ ${wrapped}`;
    ops.push({ kind: 'insert_line', line: insertedAt, text: newLine });
    return {
      sanitizedQuotes,
      tx: {
        label: `新建歌词行 L${insertedAt}`,
        ops,
        prevCaret: opts.returnCaret,
        nextCaret: opts.returnCaret,
      },
    };
  }

  const origLine = lines[opts.lyricLine - 1] ?? '';
  const { head: origHead, music: origMusic } = splitHeadMusic(origLine);
  let nextMusic: string;
  if (opts.mode === 'control') {
    const s = Math.max(0, Math.min(origMusic.length, opts.contentStart));
    const e = Math.max(s, Math.min(origMusic.length, opts.contentEnd));
    if (origMusic.slice(s, e) === cleanText) {
      return { tx: null, sanitizedQuotes };
    }
    nextMusic = origMusic.slice(0, s) + cleanText + origMusic.slice(e);
  } else {
    const trimmedOrig = origMusic.replace(/[ \t]+$/, '');
    const trimmedNext = cleanText.replace(/[ \t]+$/, '');
    if (trimmedOrig === trimmedNext) {
      return { tx: null, sanitizedQuotes: false };
    }
    const firstTok = splitIncomingLyric(trimmedNext)[0] ?? '';
    nextMusic =
      trimmedNext && needsControlWrap(trimmedNext, firstTok)
        ? `*l|"${trimmedNext.replace(/"/g, '”')}"`
        : trimmedNext;
  }

  const finalHead = hasBars
    ? origHead.length < headWidth
      ? origHead + ' '.repeat(headWidth - origHead.length)
      : origHead
    : origHead;
  const finalLine = hasBars ? `${finalHead}||${nextMusic}` : `${finalHead}${nextMusic}`;
  if (finalLine === origLine) {
    return { tx: null, sanitizedQuotes };
  }

  ops.push({ kind: 'set_line', line: opts.lyricLine, text: finalLine });
  const notice = sanitizedQuotes ? '受控歌词段内双引号已自动转为中文弯引号 ” 以保护 *l|"..." 定界' : undefined;
  return {
    sanitizedQuotes,
    notice,
    tx: {
      label: `编辑歌词 L${opts.lyricLine}`,
      ops,
      prevCaret: opts.returnCaret,
      nextCaret: opts.returnCaret,
      toast: notice,
    },
  };
}
