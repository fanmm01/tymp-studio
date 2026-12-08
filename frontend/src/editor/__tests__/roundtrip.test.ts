import { describe, expect, it } from 'vitest';
import { applyTransactionText, joinDocLines, splitDocLines } from '../documentModel';

describe('lossless .tymp text-first round-trip', () => {
  it('preserves CRLF, trailing newline, and spaces byte-for-byte on no-op transaction', () => {
    const orig = 'Title by Author\r\nchords ||C   Am  \r\nLV     ||1 2 3 4   \r\n';
    expect(joinDocLines(splitDocLines(orig))).toBe(orig);
    expect(applyTransactionText(orig, [])).toBe(orig);
  });

  it('preserves LF without trailing newline byte-for-byte', () => {
    const orig = 'A\nB||1 2 3\nC||';
    expect(joinDocLines(splitDocLines(orig))).toBe(orig);
    expect(applyTransactionText(orig, [])).toBe(orig);
  });
});
