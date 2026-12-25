/**
 * Multi-language singing G2P & expressive prosody curves for Tymp Studio SVS (Apache-2.0).
 * Supports Mandarin (zh), Cantonese (yue via compact TYJP binary table), Japanese (ja Kana/Romaji),
 * English (en built-in lyric lexicon + orthographic G2P), and Korean (ko Hangul Jamo NFD).
 */
import type { SvsExpressionParams, SvsLanguage, SvsPhraseNote } from '../api/types';

export interface SvsLanguageOption {
  code: SvsLanguage;
  label: string;
  shortLabel: string;
}

export const SVS_LANGUAGE_OPTIONS: readonly SvsLanguageOption[] = [
  { code: 'auto', label: '自动识别（按歌词/注音）', shortLabel: '自动' },
  { code: 'mandarin', label: '中文普通话 (zh)', shortLabel: '普通话' },
  { code: 'cantonese', label: '粤语 (yue)', shortLabel: '粤语' },
  { code: 'japanese', label: '日语 (ja)', shortLabel: '日语' },
  { code: 'english', label: '英语 (en)', shortLabel: '英语' },
  { code: 'korean', label: '韩语 (ko)', shortLabel: '韩语' },
] as const;

const CJK_START = 0x4e00;
const CJK_END = 0xa000;
const CJK_COUNT = CJK_END - CJK_START;

export interface HanziJyutpingTable {
  lookupChar(ch: string): string; // returns tone-bearing Jyutping e.g. "hoi2", "fut3"
}

export function parseHanziJyutpingBin(buf: ArrayBuffer | Uint8Array): HanziJyutpingTable {
  const raw = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (raw.length < 10 || raw[0] !== 0x54 || raw[1] !== 0x59 || raw[2] !== 0x4a || raw[3] !== 0x50) {
    throw new Error('invalid hanzi_jyutping.bin magic');
  }
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const nSyl = dv.getUint16(4, true);
  const poolLen = dv.getUint32(6, true);
  const idxBase = 10 + poolLen;
  if (raw.length < idxBase + CJK_COUNT * 2) {
    throw new Error('truncated hanzi_jyutping.bin payload');
  }
  const poolStr = new TextDecoder('utf-8').decode(raw.subarray(10, 10 + poolLen));
  const syllables = poolStr.split('\0').slice(0, nSyl);
  const indices = new Uint16Array(CJK_COUNT);
  for (let i = 0; i < CJK_COUNT; i++) {
    indices[i] = dv.getUint16(idxBase + i * 2, true);
  }
  return {
    lookupChar(ch: string): string {
      if (!ch) return '';
      const cp = ch.charCodeAt(0);
      if (cp < CJK_START || cp >= CJK_END) return '';
      const idx = indices[cp - CJK_START];
      return idx < syllables.length ? syllables[idx] : '';
    },
  };
}

let cachedJyutpingPromise: Promise<HanziJyutpingTable | null> | null = null;
let cachedJyutpingBytes: ArrayBuffer | null = null;

export async function loadHanziJyutpingBinBytes(url = '/svs/hanzi_jyutping.bin'): Promise<ArrayBuffer | null> {
  if (cachedJyutpingBytes) return cachedJyutpingBytes;
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    cachedJyutpingBytes = await res.arrayBuffer();
    return cachedJyutpingBytes;
  } catch {
    return null;
  }
}

export function loadHanziJyutpingTable(url = '/svs/hanzi_jyutping.bin'): Promise<HanziJyutpingTable | null> {
  if (cachedJyutpingPromise) return cachedJyutpingPromise;
  cachedJyutpingPromise = (async () => {
    const ab = await loadHanziJyutpingBinBytes(url);
    if (!ab) {
      cachedJyutpingPromise = null;
      return null;
    }
    try {
      return parseHanziJyutpingBin(ab);
    } catch {
      cachedJyutpingPromise = null;
      return null;
    }
  })();
  return cachedJyutpingPromise;
}

export function normalizeLanguageCode(raw?: string | null): SvsLanguage {
  const s = (raw || '').trim().toLowerCase();
  if (!s || s === 'auto') return 'auto';
  if (s === 'zh' || s === 'cmn' || s === 'zh-cn' || s === 'mandarin' || s === 'cn') return 'mandarin';
  if (s === 'yue' || s === 'zh-hk' || s === 'cantonese' || s === 'hk') return 'cantonese';
  if (s === 'ja' || s === 'jp' || s === 'jpn' || s === 'japanese') return 'japanese';
  if (s === 'en' || s === 'eng' || s === 'english') return 'english';
  if (s === 'ko' || s === 'kor' || s === 'kr' || s === 'korean') return 'korean';
  return 'mandarin';
}

export function detectLyricLanguage(
  lyric: string,
  ruby: string,
  requestedLang: string = 'auto',
  defaultHanziLang: 'mandarin' | 'cantonese' = 'mandarin'
): Exclude<SvsLanguage, 'auto'> {
  const rb = (ruby || '').trim();
  const colon = rb.indexOf(':');
  if (colon > 0) {
    const pref = rb.slice(0, colon).trim().toLowerCase();
    if (pref !== 'p') {
      const normPref = normalizeLanguageCode(pref);
      if (normPref !== 'auto') return normPref;
    }
  }
  const req = normalizeLanguageCode(requestedLang);
  if (req !== 'auto') return req;

  const sample = (rb || lyric || '').trim();
  if (/[\u3040-\u30ff]/.test(sample)) return 'japanese';
  if (/[\uac00-\ud7af\u1100-\u11ff]/.test(sample)) return 'korean';
  if (/[\u4e00-\u9fff]/.test(sample)) return defaultHanziLang;
  if (/^[a-zA-Z][a-zA-Z'’-]*$/.test(sample)) return 'english';
  return defaultHanziLang;
}

/* ── Cantonese (Jyutping) G2P ───────────────────────────────────────────── */
const YUE_ONSETS = [
  'ng', 'gw', 'kw', 'b', 'p', 'm', 'f', 'd', 't', 'n', 'l',
  'g', 'k', 'h', 'z', 'c', 's', 'j', 'w',
];

export function isCantoneseCheckedTone(jyutping: string): boolean {
  const base = (jyutping || '').trim().toLowerCase().replace(/[1-6]$/, '');
  return /[ptk]$/.test(base);
}

export function splitCantonesePhones(jyutping: string): string[] {
  const s = (jyutping || '').trim().toLowerCase().replace(/[1-6]/g, '').replace(/[^a-z]/g, '');
  if (!s) return ['a'];
  if (s === 'm' || s === 'ng') return [s];
  for (const on of YUE_ONSETS) {
    if (s.startsWith(on) && s.length > on.length) {
      const rime = s.slice(on.length);
      return [on, rime];
    }
  }
  return [s];
}

/* ── Japanese (Hiragana / Katakana / Romaji) G2P ────────────────────────── */
const JA_KANA_DIGRAPHS: Record<string, string[]> = {
  'きゃ': ['ky', 'a'], 'きゅ': ['ky', 'u'], 'きょ': ['ky', 'o'],
  'しゃ': ['sh', 'a'], 'しゅ': ['sh', 'u'], 'しょ': ['sh', 'o'], 'しぇ': ['sh', 'e'],
  'ちゃ': ['ch', 'a'], 'ちゅ': ['ch', 'u'], 'ちょ': ['ch', 'o'], 'ちぇ': ['ch', 'e'],
  'にゃ': ['ny', 'a'], 'にゅ': ['ny', 'u'], 'にょ': ['ny', 'o'],
  'ひゃ': ['hy', 'a'], 'ひゅ': ['hy', 'u'], 'ひょ': ['hy', 'o'],
  'みゃ': ['my', 'a'], 'みゅ': ['my', 'u'], 'みょ': ['my', 'o'],
  'りゃ': ['ry', 'a'], 'りゅ': ['ry', 'u'], 'りょ': ['ry', 'o'],
  'ぎゃ': ['gy', 'a'], 'ぎゅ': ['gy', 'u'], 'ぎょ': ['gy', 'o'],
  'じゃ': ['j', 'a'], 'じゅ': ['j', 'u'], 'じょ': ['j', 'o'], 'じぇ': ['j', 'e'],
  'びゃ': ['by', 'a'], 'びゅ': ['by', 'u'], 'びょ': ['by', 'o'],
  'ぴゃ': ['py', 'a'], 'ぴゅ': ['py', 'u'], 'ぴょ': ['py', 'o'],
  'ふぁ': ['f', 'a'], 'ふぃ': ['f', 'i'], 'ふぇ': ['f', 'e'], 'ふぉ': ['f', 'o'],
  'てぃ': ['t', 'i'], 'でぃ': ['d', 'i'], 'うぃ': ['w', 'i'], 'うぇ': ['w', 'e'], 'うぉ': ['w', 'o'],
  'ゔぁ': ['v', 'a'], 'ゔぃ': ['v', 'i'], 'ゔぇ': ['v', 'e'], 'ゔぉ': ['v', 'o'],
};

const JA_KANA_SINGLE: Record<string, string[]> = {
  'あ': ['a'], 'い': ['i'], 'う': ['u'], 'え': ['e'], 'お': ['o'],
  'ぁ': ['a'], 'ぃ': ['i'], 'ぅ': ['u'], 'ぇ': ['e'], 'ぉ': ['o'],
  'か': ['k', 'a'], 'き': ['k', 'i'], 'く': ['k', 'u'], 'け': ['k', 'e'], 'こ': ['k', 'o'],
  'さ': ['s', 'a'], 'し': ['sh', 'i'], 'す': ['s', 'u'], 'せ': ['s', 'e'], 'そ': ['s', 'o'],
  'た': ['t', 'a'], 'ち': ['ch', 'i'], 'つ': ['ts', 'u'], 'て': ['t', 'e'], 'と': ['t', 'o'],
  'な': ['n', 'a'], 'に': ['n', 'i'], 'ぬ': ['n', 'u'], 'ね': ['n', 'e'], 'の': ['n', 'o'],
  'は': ['h', 'a'], 'ひ': ['h', 'i'], 'ふ': ['f', 'u'], 'へ': ['h', 'e'], 'ほ': ['h', 'o'],
  'ま': ['m', 'a'], 'み': ['m', 'i'], 'む': ['m', 'u'], 'め': ['m', 'e'], 'も': ['m', 'o'],
  'や': ['y', 'a'], 'ゆ': ['y', 'u'], 'よ': ['y', 'o'],
  'ら': ['r', 'a'], 'り': ['r', 'i'], 'る': ['r', 'u'], 'れ': ['r', 'e'], 'ろ': ['r', 'o'],
  'わ': ['w', 'a'], 'を': ['o'], 'ん': ['N'], 'っ': ['cl'],
  'が': ['g', 'a'], 'ぎ': ['g', 'i'], 'ぐ': ['g', 'u'], 'げ': ['g', 'e'], 'ご': ['g', 'o'],
  'ざ': ['z', 'a'], 'じ': ['j', 'i'], 'ず': ['z', 'u'], 'ぜ': ['z', 'e'], 'ぞ': ['z', 'o'],
  'だ': ['d', 'a'], 'ぢ': ['j', 'i'], 'づ': ['z', 'u'], 'デ': ['d', 'e'], 'で': ['d', 'e'], 'ど': ['d', 'o'],
  'ば': ['b', 'a'], 'び': ['b', 'i'], 'ぶ': ['b', 'u'], 'べ': ['b', 'e'], 'ぼ': ['b', 'o'],
  'ぱ': ['p', 'a'], 'ぴ': ['p', 'i'], 'ぷ': ['p', 'u'], 'ぺ': ['p', 'e'], 'ぽ': ['p', 'o'],
  'ゔ': ['v', 'u'],
};

function katakanaToHiragana(s: string): string {
  let out = '';
  for (const ch of s) {
    const cp = ch.charCodeAt(0);
    if (cp >= 0x30a1 && cp <= 0x30f6) {
      out += String.fromCharCode(cp - 0x60);
    } else {
      out += ch;
    }
  }
  return out;
}

const JA_ROMAJI_ONSETS = [
  'ky', 'sh', 'ch', 'ts', 'ny', 'hy', 'my', 'ry', 'gy', 'by', 'py',
  'k', 's', 't', 'n', 'h', 'f', 'm', 'y', 'r', 'w', 'g', 'z', 'j', 'd', 'b', 'p', 'v',
];

export function japaneseToPhones(raw: string): string[] {
  const hira = katakanaToHiragana((raw || '').trim());
  if (!hira) return ['a'];
  if (/[\u3040-\u309fー]/.test(hira)) {
    const out: string[] = [];
    for (let i = 0; i < hira.length; ) {
      const pair = hira.slice(i, i + 2);
      if (pair.length === 2 && JA_KANA_DIGRAPHS[pair]) {
        out.push(...JA_KANA_DIGRAPHS[pair]);
        i += 2;
        continue;
      }
      const ch = hira[i];
      if (ch === 'ー') {
        const lastVowel = [...out].reverse().find((p) => /^[aiueo]$/.test(p));
        if (lastVowel) out.push(lastVowel);
        i += 1;
        continue;
      }
      const hit = JA_KANA_SINGLE[ch];
      if (hit) out.push(...hit);
      i += 1;
    }
    return out.length > 0 ? out : ['a'];
  }
  // Romaji syllable split (e.g. "sakura", "shi", "tsu", "n")
  const low = hira.toLowerCase().replace(/[^a-z]/g, '');
  if (!low) return ['a'];
  if (low === 'n') return ['N'];
  const out: string[] = [];
  let i = 0;
  while (i < low.length) {
    if (low[i] === 'n' && (i + 1 === low.length || !'aiueoy'.includes(low[i + 1]))) {
      out.push('N');
      i++;
      continue;
    }
    let matchedOnset = '';
    for (const on of JA_ROMAJI_ONSETS) {
      if (low.startsWith(on, i)) {
        matchedOnset = on;
        break;
      }
    }
    if (matchedOnset) {
      i += matchedOnset.length;
      if (i < low.length && 'aiueo'.includes(low[i])) {
        out.push(matchedOnset, low[i]);
        i++;
      } else {
        out.push(matchedOnset);
      }
      continue;
    }
    if ('aiueo'.includes(low[i])) {
      out.push(low[i]);
    }
    i++;
  }
  return out.length > 0 ? out : ['a'];
}

/* ── English Built-in Common Singing Lexicon + Orthographic G2P ─────────── */
const EN_COMMON_LEXICON: Record<string, string[]> = {
  a: ['ah'], i: ['ay'], the: ['dh', 'ah'], to: ['t', 'uw'], you: ['y', 'uw'], me: ['m', 'iy'],
  my: ['m', 'ay'], we: ['w', 'iy'], us: ['ah', 's'], he: ['hh', 'iy'], she: ['sh', 'iy'],
  it: ['ih', 't'], is: ['ih', 'z'], are: ['aa', 'r'], am: ['ae', 'm'], be: ['b', 'iy'],
  in: ['ih', 'n'], on: ['aa', 'n'], of: ['ah', 'v'], for: ['f', 'ao', 'r'], with: ['w', 'ih', 'dh'],
  and: ['ae', 'n', 'd'], or: ['ao', 'r'], but: ['b', 'ah', 't'], not: ['n', 'aa', 't'], no: ['n', 'ow'],
  yes: ['y', 'eh', 's'], so: ['s', 'ow'], oh: ['ow'], ah: ['aa'], la: ['l', 'aa'], na: ['n', 'aa'],
  love: ['l', 'ah', 'v'], heart: ['hh', 'aa', 'r', 't'], night: ['n', 'ay', 't'], light: ['l', 'ay', 't'],
  day: ['d', 'ey'], way: ['w', 'ey'], say: ['s', 'ey'], stay: ['s', 't', 'ey'], away: ['ah', 'w', 'ey'],
  sky: ['s', 'k', 'ay'], fly: ['f', 'l', 'ay'], high: ['hh', 'ay'], cry: ['k', 'r', 'ay'], why: ['w', 'ay'],
  eye: ['ay'], eyes: ['ay', 'z'], time: ['t', 'ay', 'm'], mind: ['m', 'ay', 'n', 'd'], find: ['f', 'ay', 'n', 'd'],
  wind: ['w', 'ih', 'n', 'd'], rain: ['r', 'ey', 'n'], pain: ['p', 'ey', 'n'], star: ['s', 't', 'aa', 'r'],
  stars: ['s', 't', 'aa', 'r', 'z'], moon: ['m', 'uw', 'n'], sun: ['s', 'ah', 'n'], dream: ['d', 'r', 'iy', 'm'],
  dreams: ['d', 'r', 'iy', 'm', 'z'], world: ['w', 'er', 'l', 'd'], song: ['s', 'ao', 'ng'], sing: ['s', 'ih', 'ng'],
  fire: ['f', 'ay', 'er'], free: ['f', 'r', 'iy'], see: ['s', 'iy'], feel: ['f', 'iy', 'l'],
  fall: ['f', 'ao', 'l'], all: ['ao', 'l'], call: ['k', 'ao', 'l'], hold: ['hh', 'ow', 'l', 'd'],
  cold: ['k', 'ow', 'l', 'd'], home: ['hh', 'ow', 'm'], alone: ['ah', 'l', 'ow', 'n'], know: ['n', 'ow'],
  go: ['g', 'ow'], slow: ['s', 'l', 'ow'], glow: ['g', 'l', 'ow'], snow: ['s', 'n', 'ow'],
  blue: ['b', 'l', 'uw'], true: ['t', 'r', 'uw'], through: ['th', 'r', 'uw'], do: ['d', 'uw'], too: ['t', 'uw'],
  here: ['hh', 'ih', 'r'], there: ['dh', 'eh', 'r'], where: ['w', 'eh', 'r'], tear: ['t', 'ih', 'r'],
  tears: ['t', 'ih', 'r', 'z'], fear: ['f', 'ih', 'r'], near: ['n', 'ih', 'r'], clear: ['k', 'l', 'ih', 'r'],
  smile: ['s', 'm', 'ay', 'l'], life: ['l', 'ay', 'f'], live: ['l', 'ih', 'v'], give: ['g', 'ih', 'v'],
  come: ['k', 'ah', 'm'], one: ['w', 'ah', 'n'], done: ['d', 'ah', 'n'], run: ['r', 'ah', 'n'],
  now: ['n', 'aw'], how: ['hh', 'aw'], down: ['d', 'aw', 'n'], sound: ['s', 'aw', 'n', 'd'],
  out: ['aw', 't'], about: ['ah', 'b', 'aw', 't'], cloud: ['k', 'l', 'aw', 'd'], loud: ['l', 'aw', 'd'],
  never: ['n', 'eh', 'v', 'er'], ever: ['eh', 'v', 'er'], forever: ['f', 'er', 'eh', 'v', 'er'],
  always: ['ao', 'l', 'w', 'ey', 'z'], still: ['s', 't', 'ih', 'l'], will: ['w', 'ih', 'l'],
  wait: ['w', 'ey', 't'], fade: ['f', 'ey', 'd'], raindrop: ['r', 'ey', 'n', 'd', 'r', 'aa', 'p'],
  shine: ['sh', 'ay', 'n'], mine: ['m', 'ay', 'n'], line: ['l', 'ay', 'n'], soul: ['s', 'ow', 'l'],
  hand: ['hh', 'ae', 'n', 'd'], stand: ['s', 't', 'ae', 'n', 'd'], back: ['b', 'ae', 'k'],
  dark: ['d', 'aa', 'r', 'k'], spark: ['s', 'p', 'aa', 'r', 'k'], voice: ['v', 'oy', 's'],
  choice: ['ch', 'oy', 's'], boy: ['b', 'oy'], joy: ['jh', 'oy'], sea: ['s', 'iy'],
  hope: ['hh', 'ow', 'p'], open: ['ow', 'p', 'ah', 'n'], broken: ['b', 'r', 'ow', 'k', 'ah', 'n'],
  memory: ['m', 'eh', 'm', 'er', 'iy'], story: ['s', 't', 'ao', 'r', 'iy'], glory: ['g', 'l', 'ao', 'r', 'iy'],
  goodbye: ['g', 'uh', 'd', 'b', 'ay'], hello: ['hh', 'ah', 'l', 'ow'], tonight: ['t', 'ah', 'n', 'ay', 't'],
  tomorrow: ['t', 'ah', 'm', 'aa', 'r', 'ow'], yesterday: ['y', 'eh', 's', 't', 'er', 'd', 'ey'],
};

export function englishToPhones(raw: string): string[] {
  const clean = (raw || '').trim().toLowerCase().replace(/[^a-z']/g, '');
  if (!clean) return ['aa'];
  const bare = clean.replace(/'/g, '');
  if (EN_COMMON_LEXICON[bare]) return [...EN_COMMON_LEXICON[bare]];
  // Lightweight orthographic ARPAbet fallback for unseen English words
  const out: string[] = [];
  let i = 0;
  while (i < bare.length) {
    const rest = bare.slice(i);
    if (rest.startsWith('tion')) { out.push('sh', 'ah', 'n'); i += 4; continue; }
    if (rest.startsWith('ing') && i + 3 === bare.length) { out.push('ih', 'ng'); i += 3; continue; }
    if (rest.startsWith('ch')) { out.push('ch'); i += 2; continue; }
    if (rest.startsWith('sh')) { out.push('sh'); i += 2; continue; }
    if (rest.startsWith('th')) { out.push('th'); i += 2; continue; }
    if (rest.startsWith('ph')) { out.push('f'); i += 2; continue; }
    if (rest.startsWith('ng')) { out.push('ng'); i += 2; continue; }
    if (rest.startsWith('ee') || rest.startsWith('ea')) { out.push('iy'); i += 2; continue; }
    if (rest.startsWith('oo')) { out.push('uw'); i += 2; continue; }
    if (rest.startsWith('ai') || rest.startsWith('ay')) { out.push('ey'); i += 2; continue; }
    if (rest.startsWith('oi') || rest.startsWith('oy')) { out.push('oy'); i += 2; continue; }
    if (rest.startsWith('ou') || rest.startsWith('ow')) { out.push('aw'); i += 2; continue; }
    if (rest.startsWith('ar')) { out.push('aa', 'r'); i += 2; continue; }
    if (rest.startsWith('er') || rest.startsWith('ir') || rest.startsWith('ur')) { out.push('er'); i += 2; continue; }
    if (rest.startsWith('or')) { out.push('ao', 'r'); i += 2; continue; }
    const ch = bare[i];
    if (ch === 'e' && i === bare.length - 1 && out.length >= 2) { i++; continue; }
    const map: Record<string, string> = {
      a: 'ae', e: 'eh', i: 'ih', o: 'aa', u: 'ah', y: i === 0 ? 'y' : 'iy',
      b: 'b', c: 'k', d: 'd', f: 'f', g: 'g', h: 'hh', j: 'jh', k: 'k',
      l: 'l', m: 'm', n: 'n', p: 'p', q: 'k', r: 'r', s: 's', t: 't',
      v: 'v', w: 'w', x: 'k', z: 'z',
    };
    if (map[ch]) out.push(map[ch]);
    i++;
  }
  return out.length > 0 ? out : ['aa'];
}

/* ── Korean (Hangul Unicode Jamo Decomposition) G2P ─────────────────────── */
const KO_ONSETS = ['g', 'kk', 'n', 'd', 'tt', 'r', 'm', 'b', 'pp', 's', 'ss', '', 'j', 'jj', 'ch', 'k', 't', 'p', 'h'];
const KO_VOWELS = ['a', 'ae', 'ya', 'yae', 'eo', 'e', 'yeo', 'ye', 'o', 'wa', 'wae', 'oe', 'yo', 'u', 'wo', 'we', 'wi', 'yu', 'eu', 'ui', 'i'];
const KO_CODAS = ['', 'k', 'k', 'k', 'n', 'n', 'n', 't', 'l', 'l', 'l', 'l', 'l', 'l', 'l', 'l', 'm', 'p', 'p', 't', 't', 'ng', 't', 't', 'k', 't', 'p', 't'];

export function koreanToPhones(raw: string): string[] {
  const out: string[] = [];
  for (const ch of (raw || '').trim()) {
    const cp = ch.charCodeAt(0);
    if (cp >= 0xac00 && cp <= 0xd7a3) {
      const idx = cp - 0xac00;
      const onset = Math.floor(idx / 588);
      const vowel = Math.floor((idx % 588) / 28);
      const coda = idx % 28;
      if (KO_ONSETS[onset]) out.push(KO_ONSETS[onset]);
      if (KO_VOWELS[vowel]) out.push(KO_VOWELS[vowel]);
      if (KO_CODAS[coda]) out.push(KO_CODAS[coda]);
    }
  }
  return out.length > 0 ? out : ['a'];
}

/* ── Expressive Frame-Level Prosody Builder (F0 + Variance Modulation) ──── */
export interface ExpressiveCurves {
  f0: Float32Array;
  energy: Float32Array;
  breathiness: Float32Array;
  tension: Float32Array;
  voicing: Float32Array;
  gender: Float32Array;
  velocity: Float32Array;
}

export function buildExpressiveProsodyCurves(
  orderedNotes: readonly SvsPhraseNote[],
  noteFrameSpans: ReadonlyArray<{ fStart: number; fEnd: number }>,
  totalFrames: number,
  frameSec: number,
  expr?: SvsExpressionParams
): ExpressiveCurves {
  const f0 = new Float32Array(totalFrames);
  const energy = new Float32Array(totalFrames).fill(-12.0);
  const breathiness = new Float32Array(totalFrames).fill(-30.0);
  const tension = new Float32Array(totalFrames).fill(0.0);
  const voicing = new Float32Array(totalFrames).fill(-6.0);
  const gender = new Float32Array(totalFrames).fill(0.0);
  const velocity = new Float32Array(totalFrames).fill(1.0);

  const breathBias = Math.max(-1, Math.min(1, expr?.breathiness ?? 0));
  const tensionBias = Math.max(-1, Math.min(1, expr?.tension ?? 0));
  const genderBias = Math.max(-1, Math.min(1, expr?.gender ?? 0));
  const velScale = Math.max(0.5, Math.min(1.5, expr?.velocity ?? 1.0));
  const vibScale = Math.max(0, Math.min(2, expr?.vibratoDepth ?? 1.0));

  for (let i = 0; i < totalFrames; i++) {
    breathiness[i] = -30.0 + breathBias * 14.0;
    tension[i] = tensionBias * 0.45;
    gender[i] = genderBias * 0.35;
    velocity[i] = velScale;
  }

  for (let idx = 0; idx < orderedNotes.length && idx < noteFrameSpans.length; idx++) {
    const n = orderedNotes[idx];
    const { fStart, fEnd } = noteFrameSpans[idx];
    if (fEnd <= fStart || fStart >= totalFrames) continue;

    const hz = 440.0 * Math.pow(2.0, (n.midi - 69.0) / 12.0);
    const nFrames = fEnd - fStart;
    const dSec = nFrames * frameSec;
    const normVel = Math.max(0.25, Math.min(1.25, (n.velocity ?? 88) / 96.0));
    const dynEnergyDb = -12.0 + (normVel - 0.9) * 14.0;
    const dynBreathDb = -30.0 + breathBias * 14.0 + (1.0 - normVel) * 6.0;
    const dynTension = tensionBias * 0.45 + (normVel - 0.9) * 0.25;

    // Optional smooth glissando target to next adjacent note
    const nextN = idx + 1 < orderedNotes.length ? orderedNotes[idx + 1] : null;
    const nextHz = nextN ? 440.0 * Math.pow(2.0, (nextN.midi - 69.0) / 12.0) : hz;

    // Subtle natural vocal onset scoop (first ~45ms starts slightly below target pitch on phrase start)
    const prevSpan = idx > 0 ? noteFrameSpans[idx - 1] : null;
    const isPhraseStart = !prevSpan || fStart - prevSpan.fEnd >= Math.round(0.08 / frameSec);
    const scoopFrames = isPhraseStart && dSec >= 0.16 ? Math.min(Math.round(0.045 / frameSec), Math.floor(nFrames / 4)) : 0;

    for (let fi = 0; fi < nFrames; fi++) {
      let curHz = hz;
      if (scoopFrames > 0 && fi < scoopFrames) {
        const u = fi / scoopFrames;
        // Rise smoothly from -35 cents to 0 cents
        const cents = -35.0 * (1 - u) * (1 - u);
        curHz = hz * Math.pow(2, cents / 1200);
      } else if (n.isGliss && nextN && fi >= Math.floor(nFrames * 0.45)) {
        const u = (fi - Math.floor(nFrames * 0.45)) / Math.max(1, nFrames - Math.floor(nFrames * 0.45));
        const smooth = u * u * (3 - 2 * u);
        curHz = hz * Math.pow(nextHz / hz, smooth);
      } else if (dSec >= 0.30 && nFrames > 1 && vibScale > 0) {
        const t = fi * frameSec;
        const env = Math.max(0, Math.min(1, (t - 0.12) / 0.18));
        const vib = 1.0 + 0.0085 * vibScale * env * Math.sin(2.0 * Math.PI * 5.4 * t);
        curHz = hz * vib;
      }
      f0[fStart + fi] = curHz;
      energy[fStart + fi] = dynEnergyDb;
      breathiness[fStart + fi] = dynBreathDb;
      tension[fStart + fi] = dynTension;
      voicing[fStart + fi] = -6.0;
    }
  }

  return { f0, energy, breathiness, tension, voicing, gender, velocity };
}
