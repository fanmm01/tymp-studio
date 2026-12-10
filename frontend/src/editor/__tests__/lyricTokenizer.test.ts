import { describe, expect, it } from 'vitest';
import { splitIncomingLyric, tokenizeLyricLine } from '../lyricTokenizer';

describe('lyricTokenizer (rule_0_3.txt & tymp2musicXML.c parity)', () => {
  it('splits bare CJK syllables, strips/attaches punctuation cleanly, and keeps - extends', () => {
    const res = tokenizeLyricLine('你， - 好！ - 世 界');
    expect(res.mode).toBe('bare');
    expect(res.tokens.map((t) => t.text)).toEqual(['你，', '-', '好！', '-', '世', '界']);
  });

  it('handles mixed English words and CJK characters without merging across boundaries', () => {
    const res = tokenizeLyricLine('hello世界 world');
    expect(res.tokens.map((t) => t.text)).toEqual(['hello', '世', '界', 'world']);
  });

  it('parses multi-segment *l|"..." control lyric lines while leaving external |mf outside tokens', () => {
    const line = '*l|"你好" |mf *l|"世界"';
    const res = tokenizeLyricLine(line);
    expect(res.mode).toBe('control');
    expect(res.segments.length).toBe(2);
    expect(res.tokens.map((t) => t.text)).toEqual(['你', '好', '世', '界']);
    // Slice offsets match original characters exactly
    for (const tk of res.tokens) {
      expect(line.slice(tk.startOffset, tk.endOffset)).toBe(tk.text);
    }
  });

  it('terminates unclosed *l" quote at first whitespace per C parser', () => {
    const res = tokenizeLyricLine('*l"你好 |mf');
    expect(res.mode).toBe('control');
    expect(res.tokens.map((t) => t.text)).toEqual(['你', '好']);
  });

  it('splitIncomingLyric splits pasted multi-character Chinese phrase into syllables', () => {
    expect(splitIncomingLyric('再见吧')).toEqual(['再', '见', '吧']);
    expect(splitIncomingLyric('fly away')).toEqual(['fly', 'away']);
    expect(splitIncomingLyric('-')).toEqual(['-']);
  });

  it('matches C99 next_lyric_token on adjacent hyphens (星-多, 星--多) while keeping intra-word hello-world intact', () => {
    const t1 = tokenizeLyricLine('星-多远');
    expect(t1.tokens.map((t) => [t.text, t.isHold])).toEqual([
      ['星', false],
      ['-', true],
      ['多', false],
      ['远', false],
    ]);
    const t2 = tokenizeLyricLine('星--多');
    expect(t2.tokens.map((t) => [t.text, t.isHold])).toEqual([
      ['星', false],
      ['-', true],
      ['-', true],
      ['多', false],
    ]);
    const t3 = tokenizeLyricLine('hello-world - again');
    expect(t3.tokens.map((t) => [t.text, t.isHold])).toEqual([
      ['hello-world', false],
      ['-', true],
      ['again', false],
    ]);
  });
});
