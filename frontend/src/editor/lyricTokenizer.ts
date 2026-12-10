/**
 * Rule-equivalent TypeScript tokenizer matching core/tymp2musicXML.c (L2660-L2763).
 * Enables Phase A zero-core-change single-note lyric editing (`lyricTransaction.ts`).
 */

export interface LyricSegment {
  index: number;
  ctlStart: number;     // index of "*l" (or 0 for bare line)
  contentStart: number; // inclusive JS string index of lyric content
  contentEnd: number;   // exclusive JS string index of lyric content
  closed: boolean;
  isControl: boolean;
  below: boolean;       // *l\... attaches below
}

export interface LyricTokenSpan {
  slot: number;         // 0-based effective lyric slot
  text: string;
  isHold: boolean;      // standalone '-' -> <extend/>
  startOffset: number;  // inclusive JS string index in raw `music`
  endOffset: number;    // exclusive JS string index in raw `music`
  segmentIdx: number;
}

export interface TokenizedLyricLine {
  mode: 'control' | 'bare';
  segments: LyricSegment[];
  tokens: LyricTokenSpan[];
}

export function isCjkPunct(cp: number): boolean {
  return (
    cp === 0x3001 || // 、
    cp === 0x3002 || // 。
    cp === 0x300a || // 《
    cp === 0x300b || // 》
    cp === 0x3008 || // 〈
    cp === 0x3009 || // 〉
    cp === 0x300c || // 「
    cp === 0x300d || // 」
    cp === 0x300e || // 『
    cp === 0x300f || // 』
    cp === 0x3010 || // 【
    cp === 0x3011 || // 】
    cp === 0x2014 || // —
    cp === 0x2018 || // ‘
    cp === 0x2019 || // ’
    cp === 0x201c || // “
    cp === 0x201d || // ”
    cp === 0x2026 || // …
    cp === 0x00b7 || // ·
    cp === 0xff01 || // ！
    cp === 0xff08 || // （
    cp === 0xff09 || // ）
    cp === 0xff0c || // ，
    cp === 0xff0e || // ．
    cp === 0xff1a || // ：
    cp === 0xff1b || // ；
    cp === 0xff1f || // ？
    cp === 0xff5e    // ～
  );
}

export function isOpeningCjkPunct(cp: number): boolean {
  return (
    cp === 0x300a || cp === 0x3008 || cp === 0x300c || cp === 0x300e ||
    cp === 0x3010 || cp === 0x2018 || cp === 0x201c || cp === 0xff08
  );
}

export function isCjkChar(cp: number): boolean {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x3040 && cp <= 0x30ff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x20000 && cp <= 0x2a6df)
  );
}

export function isWideCp(cp: number): boolean {
  return isCjkChar(cp) || isCjkPunct(cp) || (cp >= 0xff00 && cp <= 0xff60);
}

export function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    w += isWideCp(cp) ? 2 : 1;
  }
  return w;
}

/**
 * Finds all `*l"..."` / `*l|"..."` / `*l\"..."` segments inside a lyric line's `music` string,
 * mirroring `extract_lyric_text` in core/tymp2musicXML.c (unclosed quote terminates at first space).
 */
export function scanLyricSegments(music: string): LyricSegment[] {
  const segs: LyricSegment[] = [];
  let i = 0;
  while (i < music.length) {
    const pos = music.indexOf('*l', i);
    if (pos < 0) break;
    const c2 = music[pos + 2] ?? '';
    if (c2 !== '"' && c2 !== '|' && c2 !== '\\' && c2 !== ' ' && c2 !== '\t') {
      i = pos + 2;
      continue;
    }
    let p = pos + 2;
    let below = false;
    while (p < music.length && (music[p] === ' ' || music[p] === '\t' || music[p] === '|' || music[p] === '\\')) {
      if (music[p] === '\\') below = true;
      p++;
    }
    if (music[p] === '"') {
      const start = p + 1;
      const close = music.indexOf('"', start);
      if (close >= 0) {
        segs.push({
          index: segs.length,
          ctlStart: pos,
          contentStart: start,
          contentEnd: close,
          closed: true,
          isControl: true,
          below,
        });
        i = close + 1;
      } else {
        // rule.md Appendix B-11: unclosed quote terminates at first space
        let end = start;
        while (end < music.length && music[end] !== ' ' && music[end] !== '\t') end++;
        segs.push({
          index: segs.length,
          ctlStart: pos,
          contentStart: start,
          contentEnd: end,
          closed: false,
          isControl: true,
          below,
        });
        i = end;
      }
    } else {
      i = p;
    }
  }
  return segs;
}

function tokenizeRange(
  music: string,
  start: number,
  end: number,
  segIdx: number,
  startSlot: number
): LyricTokenSpan[] {
  const out: LyricTokenSpan[] = [];
  let i = start;
  let slot = startSlot;

  while (i < end) {
    while (i < end && (music[i] === ' ' || music[i] === '\t')) i++;
    if (i >= end) break;

    const tokStart = i;
    const cp0 = music.codePointAt(i)!;
    const chLen0 = cp0 > 0xffff ? 2 : 1;

    // Leading '-' = hold/extend syllable (matches C99 next_lyric_token: consumes one '-' at a time,
    // so '星-多' / '星--多' / ' - ' split identically while 'hello-world' stays a single English word)
    if (music[i] === '-') {
      out.push({ slot: slot++, text: '-', isHold: true, startOffset: i, endOffset: i + 1, segmentIdx: segIdx });
      i++;
      continue;
    }

    // Consume leading opening CJK punctuation attached to the following character
    if (isOpeningCjkPunct(cp0)) {
      i += chLen0;
      if (i < end && music[i] !== ' ' && music[i] !== '\t') {
        const nextCp = music.codePointAt(i)!;
        const nextLen = nextCp > 0xffff ? 2 : 1;
        if (nextCp >= 0x80 && !isCjkPunct(nextCp)) {
          i += nextLen;
        } else if (nextCp < 0x80) {
          while (i < end && music[i] !== ' ' && music[i] !== '\t') {
            const c = music.codePointAt(i)!;
            if (c >= 0x80) break;
            i++;
          }
        }
      }
      // Attach any trailing closing CJK punctuation
      while (i < end) {
        const c = music.codePointAt(i)!;
        if (isCjkPunct(c) && !isOpeningCjkPunct(c)) i += c > 0xffff ? 2 : 1;
        else break;
      }
      out.push({
        slot: slot++,
        text: music.slice(tokStart, i),
        isHold: false,
        startOffset: tokStart,
        endOffset: i,
        segmentIdx: segIdx,
      });
      continue;
    }

    // Non-ASCII character (CJK single syllable + trailing CJK punctuation)
    if (cp0 >= 0x80) {
      i += chLen0;
      while (i < end) {
        const c = music.codePointAt(i)!;
        if (isCjkPunct(c) && !isOpeningCjkPunct(c)) {
          i += c > 0xffff ? 2 : 1;
        } else {
          break;
        }
      }
      // Also attach ASCII punctuation directly trailing a Hanzi only if core does (core stops at space)
      out.push({
        slot: slot++,
        text: music.slice(tokStart, i),
        isHold: false,
        startOffset: tokStart,
        endOffset: i,
        segmentIdx: segIdx,
      });
      continue;
    }

    // ASCII word token: read until whitespace or non-ASCII CJK character
    while (i < end && music[i] !== ' ' && music[i] !== '\t') {
      const c = music.codePointAt(i)!;
      if (c >= 0x80) {
        if (isCjkPunct(c) && !isOpeningCjkPunct(c)) {
          i += c > 0xffff ? 2 : 1;
        }
        break;
      }
      i++;
    }
    const text = music.slice(tokStart, i);
    out.push({
      slot: slot++,
      text,
      isHold: text === '-',
      startOffset: tokStart,
      endOffset: i,
      segmentIdx: segIdx,
    });
  }
  return out;
}

export function tokenizeLyricLine(music: string): TokenizedLyricLine {
  const ctlSegs = scanLyricSegments(music);
  if (ctlSegs.length > 0) {
    const tokens: LyricTokenSpan[] = [];
    for (const seg of ctlSegs) {
      const part = tokenizeRange(music, seg.contentStart, seg.contentEnd, seg.index, tokens.length);
      tokens.push(...part);
    }
    return { mode: 'control', segments: ctlSegs, tokens };
  }
  const bareSeg: LyricSegment = {
    index: 0,
    ctlStart: 0,
    contentStart: 0,
    contentEnd: music.length,
    closed: true,
    isControl: false,
    below: false,
  };
  return {
    mode: 'bare',
    segments: [bareSeg],
    tokens: tokenizeRange(music, 0, music.length, 0, 0),
  };
}

/** Splits user input typed in LyricPill into individual slot tokens (punct stays attached). */
export function splitIncomingLyric(input: string): string[] {
  const trimmed = input.trim();
  if (!trimmed) return [];
  const res = tokenizeRange(trimmed, 0, trimmed.length, 0, 0);
  return res.map((t) => t.text);
}

export interface RenderedLyricSlot {
  slot: number;
  col: number;
  leftX: number;
  rightX: number;
}

export interface InlineLyricMapping {
  mode: 'control' | 'bare';
  segmentIdx: number;
  segmentStartSlot: number;
  contentStart: number;
  contentEnd: number;
  editableText: string;
  caretOffset: number;
  clickedSlot: number;
  missingLeadingSlots: number;
}

function clampInt(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, Math.round(v)));
}

/**
 * Maps a single-click X pixel on a voice's Canvas lyric strip to the exact JS character
 * offset inside the raw lyric string (or inside the clicked `*l|"..."` control segment),
 * so single-click inline lyric editing starts right where the user clicked.
 */
export function mapClickToLyricOffset(
  music: string,
  clickX: number,
  slots: readonly RenderedLyricSlot[]
): InlineLyricMapping {
  const tokLine = tokenizeLyricLine(music);
  const segs = tokLine.segments;
  const tokens = tokLine.tokens;
  const sortedSlots = [...slots].sort((a, b) => a.leftX - b.leftX);

  const firstSlotOfSeg = (segIdx: number): number => {
    const first = tokens.find((t) => t.segmentIdx === segIdx);
    if (first) return first.slot;
    let count = 0;
    for (const t of tokens) {
      if (t.segmentIdx < segIdx) count++;
    }
    return count;
  };

  const makeResult = (
    segIdx: number,
    rawOffset: number,
    clickedSlot: number,
    missingLeadingSlots: number
  ): InlineLyricMapping => {
    const seg = segs[Math.max(0, Math.min(segs.length - 1, segIdx))] ?? {
      index: 0,
      ctlStart: 0,
      contentStart: 0,
      contentEnd: music.length,
      closed: true,
      isControl: false,
      below: false,
    };
    const isBare = tokLine.mode === 'bare';
    const rawSlice = music.slice(seg.contentStart, seg.contentEnd);
    const editableText = isBare ? rawSlice.replace(/[ \t]+$/, '') : rawSlice;
    const rel = rawOffset - seg.contentStart;
    return {
      mode: tokLine.mode,
      segmentIdx: seg.index,
      segmentStartSlot: firstSlotOfSeg(seg.index),
      contentStart: seg.contentStart,
      contentEnd: seg.contentEnd,
      editableText,
      caretOffset: clampInt(rel, 0, editableText.length),
      clickedSlot,
      missingLeadingSlots: Math.max(0, missingLeadingSlots),
    };
  };

  if (!sortedSlots.length) {
    const lastSeg = segs.length - 1;
    return makeResult(lastSeg, segs[lastSeg]?.contentEnd ?? music.length, 0, 0);
  }

  // 1) Left of first rendered note slot
  if (clickX < sortedSlots[0].leftX) {
    return makeResult(0, segs[0]?.contentStart ?? 0, sortedSlots[0].slot, 0);
  }

  // 2) Exact hit inside a rendered slot's bounding box
  for (const rs of sortedSlots) {
    if (clickX >= rs.leftX && clickX <= rs.rightX) {
      const tok = tokens[rs.slot];
      if (tok) {
        const w = Math.max(1, rs.rightX - rs.leftX);
        const ratio = Math.max(0, Math.min(1, (clickX - rs.leftX) / w));
        const isAsciiWord = tok.text.length >= 2 && (tok.text.codePointAt(0) ?? 0) < 0x80;
        const off = isAsciiWord
          ? tok.startOffset + Math.round(ratio * tok.text.length)
          : ratio < 0.5
          ? tok.startOffset
          : tok.endOffset;
        return makeResult(tok.segmentIdx, off, rs.slot, 0);
      }
      const lastSeg = segs.length - 1;
      const lastSegEnd = segs[lastSeg]?.contentEnd ?? music.length;
      return makeResult(lastSeg, lastSegEnd, rs.slot, rs.slot - tokens.length);
    }
  }

  // 3) Between two adjacent note slots
  for (let i = 0; i < sortedSlots.length - 1; i++) {
    const prev = sortedSlots[i];
    const next = sortedSlots[i + 1];
    if (clickX > prev.rightX && clickX < next.leftX) {
      const prevTok = tokens[prev.slot];
      if (prevTok) {
        return makeResult(prevTok.segmentIdx, prevTok.endOffset, prev.slot + 1, 0);
      }
      const nextTok = tokens[next.slot];
      if (nextTok) {
        return makeResult(nextTok.segmentIdx, nextTok.startOffset, next.slot, 0);
      }
      const lastSeg = segs.length - 1;
      return makeResult(lastSeg, segs[lastSeg]?.contentEnd ?? music.length, next.slot, next.slot - tokens.length);
    }
  }

  // 4) Past the rightmost rendered note slot
  const lastSlot = sortedSlots[sortedSlots.length - 1];
  const lastSeg = segs.length - 1;
  return makeResult(
    lastSeg,
    segs[lastSeg]?.contentEnd ?? music.length,
    lastSlot.slot,
    Math.max(0, lastSlot.slot - tokens.length)
  );
}

/**
 * Live 0ms tokenizer for the active inline lyric draft string: returns the tokenized
 * syllable list (with global `slot` starting at `segmentStartSlot`) and the active slot
 * currently targeted by `caretOffset`.
 */
export function inspectInlineLyricDraft(
  draft: string,
  caretOffset: number,
  segmentStartSlot = 0
): { tokens: LyricTokenSpan[]; activeSlot: number } {
  const tokens = tokenizeRange(draft, 0, draft.length, 0, segmentStartSlot);
  if (!tokens.length) return { tokens, activeSlot: segmentStartSlot };
  for (const tk of tokens) {
    if (caretOffset < tk.endOffset) return { tokens, activeSlot: tk.slot };
  }
  return { tokens, activeSlot: segmentStartSlot + tokens.length };
}
