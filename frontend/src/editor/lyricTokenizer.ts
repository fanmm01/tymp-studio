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
  text: string;         // clean display lyric (without inline [ruby] suffix)
  rawText?: string;     // raw source token slice including optional [ruby]
  ruby?: string;        // optional inline pronunciation annotation from 字[读音]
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

export function isLyricWs(cp: number): boolean {
  return cp === 0x20 || cp === 0x09 || cp === 0x0d || cp === 0x0a || cp === 0x3000 || cp === 0x00a0;
}

export function isLyricOpenPunct(cp: number): boolean {
  return (
    cp === 0x28 || // (
    cp === 0x5b || // [
    cp === 0x7b || // {
    cp === 0x3008 || // 〈
    cp === 0x300a || // 《
    cp === 0x300c || // 「
    cp === 0x300e || // 『
    cp === 0x3010 || // 【
    cp === 0x3014 || // 〔
    cp === 0x3016 || // 〖
    cp === 0x2018 || // ‘
    cp === 0x201c || // “
    cp === 0xff08 || // （
    cp === 0xff3b || // ［
    cp === 0xff5b    // ｛
  );
}

export function isLyricClosePunct(cp: number): boolean {
  return (
    cp === 0x2c || // ,
    cp === 0x2e || // .
    cp === 0x21 || // !
    cp === 0x3f || // ?
    cp === 0x3b || // ;
    cp === 0x3a || // :
    cp === 0x29 || // )
    cp === 0x5d || // ]
    cp === 0x7d || // }
    cp === 0x2f || // /
    cp === 0x5c || // \
    cp === 0x7e || // ~
    cp === 0x27 || // '
    cp === 0x22 || // "
    cp === 0x3001 || // 、
    cp === 0x3002 || // 。
    cp === 0x3009 || // 〉
    cp === 0x300b || // 》
    cp === 0x300d || // 」
    cp === 0x300f || // 』
    cp === 0x3011 || // 】
    cp === 0x3015 || // 〕
    cp === 0x3017 || // 〗
    cp === 0x2013 || // –
    cp === 0x2014 || // —
    cp === 0x2015 || // ―
    cp === 0x2019 || // ’
    cp === 0x201d || // ”
    cp === 0x2026 || // …
    cp === 0x22ef || // ⋯
    cp === 0x00b7 || // ·
    cp === 0x2022 || // •
    cp === 0x301c || // 〜
    cp === 0x30fb || // ・
    cp === 0x203b || // ※
    cp === 0xff01 || // ！
    cp === 0xff02 || // ＂
    cp === 0xff07 || // ＇
    cp === 0xff09 || // ）
    cp === 0xff0c || // ，
    cp === 0xff0e || // ．
    cp === 0xff0f || // ／
    cp === 0xff1a || // ：
    cp === 0xff1b || // ；
    cp === 0xff1f || // ？
    cp === 0xff3d || // ］
    cp === 0xff5d || // ｝
    cp === 0xff5e    // ～
  );
}

export function isCjkPunct(cp: number): boolean {
  return cp >= 0x80 && (isLyricOpenPunct(cp) || isLyricClosePunct(cp));
}

export function isOpeningCjkPunct(cp: number): boolean {
  return cp >= 0x80 && isLyricOpenPunct(cp);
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

function isAsciiAlnum(cp: number): boolean {
  return (cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a);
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
    // 1. Skip whitespace AND any isolated closing/standalone punctuation (never steals a note slot!)
    while (i < end) {
      const cp = music.codePointAt(i)!;
      const cl = cp > 0xffff ? 2 : 1;
      if (isLyricWs(cp) || isLyricClosePunct(cp)) {
        i += cl;
        continue;
      }
      break;
    }
    if (i >= end) break;

    const tokStart = i;

    // 2. Leading '-' or fullwidth '－' = hold/extend syllable (1 per slot)
    if (music[i] === '-' || music.codePointAt(i) === 0xff0d) {
      out.push({
        slot: slot++,
        text: '-',
        rawText: music[i],
        isHold: true,
        startOffset: i,
        endOffset: i + 1,
        segmentIdx: segIdx,
      });
      i++;
      continue;
    }

    // 3. Consume any leading opening punctuation; if NOT followed by a real syllable, skip it without stealing a slot!
    let openPrefix = '';
    while (i < end) {
      const cp = music.codePointAt(i)!;
      if (!isLyricOpenPunct(cp)) break;
      const cl = cp > 0xffff ? 2 : 1;
      openPrefix += music.slice(i, i + cl);
      i += cl;
    }
    if (i >= end) break;
    const afterOpenCp = music.codePointAt(i)!;
    if (isLyricWs(afterOpenCp) || isLyricClosePunct(afterOpenCp)) {
      // Isolated opening punctuation (e.g. `「 」` or `(` before space) — do NOT allocate a slot!
      continue;
    }
    if (music[i] === '-' || afterOpenCp === 0xff0d) {
      // Opening punct immediately before '-' hold: ignore punct, let '-' be parsed next
      continue;
    }

    // 4. Consume core syllable (1 non-ASCII char OR 1 ASCII word stopping before non-ASCII / '[' / trailing punct)
    let coreText = '';
    if (afterOpenCp >= 0x80) {
      const cl = afterOpenCp > 0xffff ? 2 : 1;
      coreText = music.slice(i, i + cl);
      i += cl;
    } else {
      const wordStart = i;
      while (i < end) {
        const c = music.codePointAt(i)!;
        if (isLyricWs(c) || c >= 0x80 || c === 0x5b /* '[' */ || isLyricOpenPunct(c)) break;
        if (c === 0x27 /* '\'' */ || c === 0x2d /* '-' */) {
          // Keep internal apostrophe/hyphen in contractions/compounds (`don't`, `self-made`) only if followed by alnum
          const nxt = i + 1 < end ? music.codePointAt(i + 1)! : 0;
          if (i > wordStart && isAsciiAlnum(nxt)) {
            i++;
            continue;
          }
          if (c === 0x2d) break; // trailing '-' belongs to next hold token
          break;
        }
        if (isLyricClosePunct(c)) break;
        i++;
      }
      coreText = music.slice(wordStart, i);
    }

    if (!coreText) {
      // Defensive forward progress
      const cp = music.codePointAt(i)!;
      i += cp > 0xffff ? 2 : 1;
      continue;
    }

    // 5. Optional inline ruby pronunciation annotation `[...]` right after core syllable (e.g. `长[cháng]`, `行[hang2]`, `海[yue:hoi2]`)
    let ruby: string | undefined;
    if (i < end && music[i] === '[') {
      const closeIdx = music.indexOf(']', i + 1);
      if (closeIdx > i + 1 && closeIdx < end) {
        const inner = music.slice(i + 1, closeIdx);
        if (!/[\r\n]/.test(inner)) {
          ruby = inner.trim();
          i = closeIdx + 1;
        }
      }
    }

    // 6. Attach trailing closing punctuation (both CJK and ASCII) directly to this syllable
    let closeSuffix = '';
    while (i < end) {
      const c = music.codePointAt(i)!;
      if (!isLyricClosePunct(c)) break;
      const cl = c > 0xffff ? 2 : 1;
      closeSuffix += music.slice(i, i + cl);
      i += cl;
    }

    // Also allow `[ruby]` placed after trailing punctuation just in case (unlikely, keeps parity)
    if (!ruby && i < end && music[i] === '[') {
      const closeIdx = music.indexOf(']', i + 1);
      if (closeIdx > i + 1 && closeIdx < end) {
        const inner = music.slice(i + 1, closeIdx);
        if (!/[\r\n]/.test(inner)) {
          ruby = inner.trim();
          i = closeIdx + 1;
          // Consume any remaining closing punctuation right after `[ruby]` (e.g. `〖海，[yue:hoi2]〗`)
          while (i < end) {
            const c = music.codePointAt(i)!;
            if (!isLyricClosePunct(c)) break;
            const cl = c > 0xffff ? 2 : 1;
            closeSuffix += music.slice(i, i + cl);
            i += cl;
          }
        }
      }
    }

    const displayText = openPrefix + coreText + closeSuffix;
    out.push({
      slot: slot++,
      text: displayText,
      rawText: music.slice(tokStart, i),
      ...(ruby ? { ruby } : {}),
      isHold: false,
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

/** Splits user input typed in LyricPill into individual slot tokens (preserving inline `[ruby]` annotations). */
export function splitIncomingLyric(input: string): string[] {
  const trimmed = input.trim();
  if (!trimmed) return [];
  const res = tokenizeRange(trimmed, 0, trimmed.length, 0, 0);
  return res.map((t) => t.rawText ?? t.text);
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
