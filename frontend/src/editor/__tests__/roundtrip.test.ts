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

  it('inserts Space Notepad-style pushing subsequent characters right by 1 column', () => {
    const orig = 'LV||123';
    const out = applyTransactionText(orig, [
      { kind: 'splice_music', line: 1, start: 1, deleteCount: 0, insert: ' ', headWidth: 2 },
    ]);
    expect(out).toBe('LV||1 23');
    // On virtual whitespace past EOL, pads and appends 1 space
    const out2 = applyTransactionText('LV||1', [
      { kind: 'splice_music', line: 1, start: 3, deleteCount: 0, insert: ' ', headWidth: 2 },
    ]);
    expect(out2).toBe('LV||1   ');
  });
});
