/**
 * Hunk-level (per-voice / per-group) partial Diff engine for AI patch approval.
 * Splits differences between originalText and proposedText into independently toggleable hunks
 * and cleanly reconstructs the merged `.tymp` text from any subset of accepted hunks.
 */
import { splitDocLines, joinDocLines } from './documentModel';

export interface DiffHunk {
  id: string;
  label: string;
  origStart: number; // 0-based line index in original
  origCount: number;
  propStart: number; // 0-based line index in proposed
  propCount: number;
  origLines: string[];
  propLines: string[];
}

function guessHunkLabel(origLines: string[], propLines: string[], origStart: number): string {
  const sample = [...propLines, ...origLines];
  for (const ln of sample) {
    const bar = ln.indexOf('||');
    if (bar > 0) {
      const head = ln.slice(0, bar).trim();
      if (head && !head.startsWith('/*')) {
        return `L${origStart + 1} · ${head.slice(0, 24)}`;
      }
      if (head.startsWith('/*')) {
        return `L${origStart + 1} · 歌词行`;
      }
    }
    const tr = ln.trim();
    if (tr.startsWith('{') || tr.startsWith('&') || tr.startsWith('chords:')) {
      return `L${origStart + 1} · ${tr.slice(0, 24)}`;
    }
  }
  return `L${origStart + 1}–L${origStart + Math.max(1, origLines.length)}`;
}

/**
 * Simple Myers/LCS line diff grouped into contiguous change hunks.
 * Falls back to windowed prefix/suffix alignment on very large files (> 2000 lines) for O(N) speed.
 */
export function extractDiffHunks(originalText: string, proposedText: string): DiffHunk[] {
  const orig = splitDocLines(originalText).lines;
  const prop = splitDocLines(proposedText).lines;
  if (orig.length === prop.length && orig.every((l, i) => l === prop[i])) {
    return [];
  }

  // Trim shared prefix and suffix first
  let pre = 0;
  while (pre < orig.length && pre < prop.length && orig[pre] === prop[pre]) pre++;
  let suf = 0;
  while (
    suf < orig.length - pre &&
    suf < prop.length - pre &&
    orig[orig.length - 1 - suf] === prop[prop.length - 1 - suf]
  ) {
    suf++;
  }

  const a = orig.slice(pre, orig.length - suf);
  const b = prop.slice(pre, prop.length - suf);

  // If inner diff is huge, return one safe hunk covering the changed window
  if (a.length * b.length > 900_000) {
    return [
      {
        id: `hunk-0`,
        label: guessHunkLabel(a, b, pre),
        origStart: pre,
        origCount: a.length,
        propStart: pre,
        propCount: b.length,
        origLines: a,
        propLines: b,
      },
    ];
  }

  // Standard DP LCS table over the trimmed inner slice
  const n = a.length;
  const m = b.length;
  const dp = new Int32Array((n + 1) * (m + 1));
  const W = m + 1;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i * W + j] = dp[(i + 1) * W + (j + 1)] + 1;
      } else {
        const down = dp[(i + 1) * W + j];
        const right = dp[i * W + (j + 1)];
        dp[i * W + j] = down >= right ? down : right;
      }
    }
  }

  // Walk DP to emit contiguous edit blocks separated by equal lines
  const hunks: DiffHunk[] = [];
  let i = 0;
  let j = 0;
  let curOrigStart = -1;
  let curPropStart = -1;
  let curOrig: string[] = [];
  let curProp: string[] = [];

  const flush = () => {
    if (curOrig.length === 0 && curProp.length === 0) return;
    const idx = hunks.length;
    hunks.push({
      id: `hunk-${idx}`,
      label: guessHunkLabel(curOrig, curProp, curOrigStart),
      origStart: curOrigStart,
      origCount: curOrig.length,
      propStart: curPropStart,
      propCount: curProp.length,
      origLines: curOrig,
      propLines: curProp,
    });
    curOrigStart = -1;
    curPropStart = -1;
    curOrig = [];
    curProp = [];
  };

  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      flush();
      i++;
      j++;
    } else if (i < n && (j === m || dp[(i + 1) * W + j] >= dp[i * W + (j + 1)])) {
      if (curOrigStart < 0) {
        curOrigStart = pre + i;
        curPropStart = pre + j;
      }
      curOrig.push(a[i]);
      i++;
    } else {
      if (curOrigStart < 0) {
        curOrigStart = pre + i;
        curPropStart = pre + j;
      }
      curProp.push(b[j]);
      j++;
    }
  }
  flush();
  return hunks;
}

/**
 * Applies only hunks whose `id` is present in `acceptedIds` onto `originalText`.
 */
export function computeHunkMergedText(
  originalText: string,
  hunks: readonly DiffHunk[],
  acceptedIds: ReadonlySet<string>
): string {
  const parsed = splitDocLines(originalText);
  const orig = parsed.lines;
  const sorted = [...hunks].sort((a, b) => a.origStart - b.origStart);

  const out: string[] = [];
  let cursor = 0;
  for (const h of sorted) {
    while (cursor < h.origStart && cursor < orig.length) {
      out.push(orig[cursor++]);
    }
    if (acceptedIds.has(h.id)) {
      out.push(...h.propLines);
    } else {
      out.push(...h.origLines);
    }
    cursor = h.origStart + h.origCount;
  }
  while (cursor < orig.length) {
    out.push(orig[cursor++]);
  }
  return joinDocLines({ lines: out, eol: parsed.eol, trailingNewline: parsed.trailingNewline });
}
