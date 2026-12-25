/**
 * Cross-platform client-side DiffSinger phonemizer, compact Hanzi->Pinyin binary table
 * parser (TYPY), YAML/dsdict loader, P0-2 safety validator, and PCM16 WAV encoder.
 * Mirrors svs_worker/tymp_svs_worker.py & Android SvsPhonemizer.java 1:1.
 */
import type { SvsPhraseNote, SvsVoicebankInfo } from '../api/types';
import {
  detectLyricLanguage,
  englishToPhones,
  japaneseToPhones,
  koreanToPhones,
  splitCantonesePhones,
  type HanziJyutpingTable,
} from './multiLangPhonemizer';

export const MAX_PHRASE_FRAMES = 4096;
export const MAX_PHRASE_NOTES = 256;
export const MAX_NOTE_DUR_SEC = 20.0;
export const MAX_PHRASE_SPAN_SEC = 30.0;
export const MAX_ZIP_EXTRACT_BYTES = 1600 * 1024 * 1024;
export const MAX_ZIP_FILES = 8192;

const CJK_START = 0x4e00;
const CJK_END = 0xa000;
const CJK_COUNT = CJK_END - CJK_START;

const PINYIN_INITIALS = [
  'zh', 'ch', 'sh', 'b', 'p', 'm', 'f', 'd', 't', 'n', 'l',
  'g', 'k', 'h', 'j', 'q', 'x', 'r', 'z', 'c', 's', 'y', 'w',
];

const TONE_MAP: Record<string, string> = {
  'ā': 'a', 'á': 'a', 'ǎ': 'a', 'à': 'a',
  'ē': 'e', 'é': 'e', 'ě': 'e', 'è': 'e',
  'ī': 'i', 'í': 'i', 'ǐ': 'i', 'ì': 'i',
  'ō': 'o', 'ó': 'o', 'ǒ': 'o', 'ò': 'o',
  'ū': 'u', 'ú': 'u', 'ǔ': 'u', 'ù': 'u',
  'ǖ': 'v', 'ǘ': 'v', 'ǚ': 'v', 'ǜ': 'v', 'ü': 'v',
};

const LANG_PREFIX_MAP: Record<string, string[]> = {
  mandarin: ['zh', 'cmn', 'mandarin'],
  zh: ['zh', 'cmn', 'mandarin'],
  cmn: ['zh', 'cmn', 'mandarin'],
  cantonese: ['yue', 'cantonese', 'zh'],
  yue: ['yue', 'cantonese', 'zh'],
  japanese: ['ja', 'jp', 'jpn'],
  ja: ['ja', 'jp', 'jpn'],
  jp: ['ja', 'jp', 'jpn'],
  english: ['en', 'eng'],
  en: ['en', 'eng'],
  korean: ['ko', 'kor', 'kr'],
  ko: ['ko', 'kor', 'kr'],
};

export function curatedSvsPresets(): SvsVoicebankInfo[] {
  return [
    {
      id: 'chiaki-diffsinger',
      name: 'CHiAKi 千亞紀',
      languages: ['mandarin', 'cantonese', 'japanese', 'english'],
      approxSizeMb: 430,
      homepage: 'https://huggingface.co/chiakic/chiaki-diffsinger',
      downloadUrl: 'https://huggingface.co/chiakic/chiaki-diffsinger/resolve/main/Chiaki.zip',
      mirrorUrls: ['https://hf-mirror.com/chiakic/chiaki-diffsinger/resolve/main/Chiaki.zip'],
      license: 'OpenVPI DiffSinger · chiaki_vocoder (Apache-2.0) · 免费使用需署名',
      attribution: 'Vocals: CHiAKi (DiffSinger)',
      description: '多语种（中文普通话/粤语/日语/英语等）高质量开源 DiffSinger 声库，内置 Apache-2.0 声码器。',
      preset: true,
      installed: false,
      ready: false,
    },
    {
      id: 'qixuan-diffsinger',
      name: '绮萱 Qixuan',
      languages: ['mandarin'],
      approxSizeMb: 401,
      homepage: 'https://github.com/yqzhishen/qixuan-diffsinger',
      downloadUrl: 'https://github.com/yqzhishen/qixuan-diffsinger/releases/download/v2.7.0/Qixuan_v2.7.0_DiffSinger_OpenUtau.zip',
      license: 'OpenVPI DiffSinger · 免费使用需署名 绮萱 Qixuan',
      attribution: 'Vocals: 绮萱 Qixuan (DiffSinger)',
      description: '轻量化中文普通话清亮女声 DiffSinger 声库，适合流行与国风清唱试听。',
      preset: true,
      installed: false,
      ready: false,
    },
  ];
}

export function sanitizeVoicebankId(raw: string): string {
  const s = (raw || '').trim().toLowerCase();
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch === '-' || ch === '_') {
      out += ch;
    } else if (ch === ' ' || ch === '.') {
      out += '-';
    }
  }
  out = out.replace(/^[-_]+|[-_]+$/g, '');
  if (!out) out = `custom-${Math.floor(Date.now() / 1000)}`;
  return out.slice(0, 48);
}

export interface HanziPinyinTable {
  lookupChar(ch: string): string;
}

export function parseHanziPinyinBin(buf: ArrayBuffer | Uint8Array): HanziPinyinTable {
  const raw = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (raw.length < 10 || raw[0] !== 0x54 || raw[1] !== 0x59 || raw[2] !== 0x50 || raw[3] !== 0x59) {
    throw new Error('invalid hanzi_pinyin.bin magic');
  }
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const nSyl = dv.getUint16(4, true);
  const poolLen = dv.getUint32(6, true);
  const idxBase = 10 + poolLen;
  if (raw.length < idxBase + CJK_COUNT * 2) {
    throw new Error('truncated hanzi_pinyin.bin payload');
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

let cachedTablePromise: Promise<HanziPinyinTable | null> | null = null;

export function loadHanziPinyinTable(url = '/svs/hanzi_pinyin.bin'): Promise<HanziPinyinTable | null> {
  if (cachedTablePromise) return cachedTablePromise;
  cachedTablePromise = (async () => {
    try {
      const res = await fetch(url);
      if (!res.ok) {
        cachedTablePromise = null;
        return null;
      }
      const ab = await res.arrayBuffer();
      return parseHanziPinyinBin(ab);
    } catch {
      cachedTablePromise = null;
      return null;
    }
  })();
  return cachedTablePromise;
}

export function normalizePinyinSyllable(raw: string): string {
  const low = (raw || '').trim().toLowerCase().replace(/[āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜü]/g, (m) => TONE_MAP[m] ?? m);
  return low.replace(/[1-5]/g, '').replace(/[^a-zv]/g, '');
}

export function splitPinyinPhones(syl: string): string[] {
  const s = normalizePinyinSyllable(syl);
  if (!s) return ['a'];
  for (const ini of PINYIN_INITIALS) {
    if (s.startsWith(ini) && s.length > ini.length) {
      let fin = s.slice(ini.length);
      if ((ini === 'j' || ini === 'q' || ini === 'x' || ini === 'y') && fin.startsWith('u')) {
        fin = 'v' + fin.slice(1);
      }
      return [ini, fin];
    }
  }
  return [s];
}

export function parseSimpleYaml(text: string): Record<string, string | number | boolean | string[]> {
  const out: Record<string, string | number | boolean | string[]> = {};
  const lines = text.split(/\r?\n/);
  let currentListKey = '';
  for (const rawLine of lines) {
    const noComment = rawLine.replace(/#.*$/, '');
    const trimmed = noComment.trim();
    if (!trimmed) continue;
    if (currentListKey && /^\s+-\s+/.test(noComment)) {
      const item = trimmed.replace(/^-\s+/, '').replace(/^['"]|['"]$/g, '').trim();
      const arr = out[currentListKey];
      if (Array.isArray(arr) && item) arr.push(item);
      continue;
    }
    currentListKey = '';
    const colon = trimmed.indexOf(':');
    if (colon <= 0) continue;
    const k = trimmed.slice(0, colon).trim();
    const vRaw = trimmed.slice(colon + 1).trim();
    if (!vRaw) {
      out[k] = [];
      currentListKey = k;
      continue;
    }
    if (vRaw.startsWith('[') && vRaw.endsWith(']')) {
      const inner = vRaw.slice(1, -1).trim();
      out[k] = inner
        ? inner.split(',').map((x) => x.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
        : [];
      continue;
    }
    const v = vRaw.replace(/^['"]|['"]$/g, '');
    if (v.toLowerCase() === 'true' || v.toLowerCase() === 'false') {
      out[k] = v.toLowerCase() === 'true';
    } else if (/^-?\d+$/.test(v)) {
      out[k] = Number.parseInt(v, 10);
    } else if (/^-?\d+\.\d+$/.test(v)) {
      out[k] = Number.parseFloat(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function parseDsDictYaml(text: string, target: Map<string, string[]>): void {
  const lines = text.split(/\r?\n/);
  let inEntries = false;
  let curGrapheme = '';
  let curPhones: string[] = [];
  let inPhonemesList = false;

  const flush = () => {
    if (curGrapheme && curPhones.length > 0 && !target.has(curGrapheme)) {
      target.set(curGrapheme, curPhones);
    }
    curGrapheme = '';
    curPhones = [];
    inPhonemesList = false;
  };

  for (const rawLine of lines) {
    const clean = rawLine.replace(/#.*$/, '');
    const t = clean.trim();
    if (!t) continue;
    if (/^entries\s*:/.test(t)) {
      inEntries = true;
      continue;
    }
    if (!inEntries) continue;
    if (/^\s*-\s+grapheme\s*:/.test(clean)) {
      flush();
      const val = t.replace(/^-\s+grapheme\s*:/, '').trim().replace(/^['"]|['"]$/g, '').toLowerCase();
      curGrapheme = val;
      continue;
    }
    if (/^\s*grapheme\s*:/.test(clean)) {
      const val = t.replace(/^grapheme\s*:/, '').trim().replace(/^['"]|['"]$/g, '').toLowerCase();
      curGrapheme = val;
      continue;
    }
    if (/^\s*-?\s*phonemes\s*:/.test(clean)) {
      const rest = t.replace(/^-?\s*phonemes\s*:/, '').trim();
      if (!rest) {
        inPhonemesList = true;
      } else if (rest.startsWith('[') && rest.endsWith(']')) {
        curPhones = rest.slice(1, -1).split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
        inPhonemesList = false;
      } else {
        curPhones = rest.replace(/^['"]|['"]$/g, '').split(/\s+/).filter(Boolean);
        inPhonemesList = false;
      }
      continue;
    }
    if (inPhonemesList && /^\s*-\s+/.test(clean)) {
      const tok = t.replace(/^-\s+/, '').trim().replace(/^['"]|['"]$/g, '');
      if (tok) curPhones.push(tok);
      continue;
    }
    if (/^[a-zA-Z_]/.test(clean)) {
      flush();
      inEntries = false;
    }
  }
  flush();
}

export function parseTxtDict(text: string, target: Map<string, string[]>): void {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const tabIdx = line.indexOf('\t');
    let word = '';
    let rest = '';
    if (tabIdx > 0) {
      word = line.slice(0, tabIdx).trim().toLowerCase();
      rest = line.slice(tabIdx + 1).trim();
    } else {
      const m = /^(\S+)\s+(.+)$/.exec(line);
      if (!m) continue;
      word = m[1].trim().toLowerCase();
      rest = m[2].trim();
    }
    const phones = rest.split(/\s+/).filter(Boolean);
    if (word && phones.length > 0 && !target.has(word)) {
      target.set(word, phones);
    }
  }
}

export class ClientPhonemizer {
  readonly phonemeToId = new Map<string, number>();
  readonly langToId = new Map<string, number>();
  readonly wordDict = new Map<string, string[]>();
  private readonly hanziTable: HanziPinyinTable | null;
  private readonly jyutpingTable: HanziJyutpingTable | null;

  constructor(hanziTable: HanziPinyinTable | null, jyutpingTable: HanziJyutpingTable | null = null) {
    this.hanziTable = hanziTable;
    this.jyutpingTable = jyutpingTable;
  }

  hasAP(): boolean {
    const ap = this.phonemeToId.get('AP');
    const sp = this.phonemeToId.get('SP');
    return ap !== undefined && ap !== sp;
  }

  loadPhonemes(text: string, isJson: boolean): void {
    try {
      if (isJson) {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) {
          parsed.forEach((k, idx) => {
            if (k) this.phonemeToId.set(String(k), idx);
          });
        } else if (parsed && typeof parsed === 'object') {
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof v === 'number') this.phonemeToId.set(k, v);
          }
        }
      } else {
        text.split(/\r?\n/).forEach((line, idx) => {
          const ph = line.trim();
          if (ph) this.phonemeToId.set(ph, idx);
        });
      }
    } catch {
      /* ignore malformed phoneme table */
    }
    if (!this.phonemeToId.has('SP')) this.phonemeToId.set('SP', 0);
    if (!this.phonemeToId.has('AP')) this.phonemeToId.set('AP', this.phonemeToId.get('SP') ?? 0);
  }

  loadLanguages(text: string): void {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) {
        parsed.forEach((k, idx) => {
          if (k) this.langToId.set(String(k).toLowerCase(), idx);
        });
      } else if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'number') this.langToId.set(k.toLowerCase(), v);
        }
      }
    } catch {
      /* ignore */
    }
  }

  lookupPhoneme(ph: string, langHint = 'mandarin'): [number, number] {
    const prefs = LANG_PREFIX_MAP[(langHint || 'mandarin').toLowerCase()] ?? ['zh', 'cmn', 'mandarin'];
    const langFor = (tok: string): number => {
      const slash = tok.indexOf('/');
      if (slash > 0) {
        const hit = this.langToId.get(tok.slice(0, slash).toLowerCase());
        if (hit !== undefined) return hit;
      }
      for (const pr of prefs) {
        const hit = this.langToId.get(pr);
        if (hit !== undefined) return hit;
      }
      return 0;
    };

    const exact = this.phonemeToId.get(ph);
    if (exact !== undefined) return [exact, langFor(ph)];

    const allPrefs = [...prefs, 'zh', 'mandarin', 'cmn', 'yue', 'ja', 'en', 'ko'];
    const seen = new Set<string>();
    for (const pr of allPrefs) {
      if (seen.has(pr)) continue;
      seen.add(pr);
      const cand = `${pr}/${ph}`;
      const hit = this.phonemeToId.get(cand);
      if (hit !== undefined) return [hit, langFor(cand)];
    }
    const lowHit = this.phonemeToId.get(ph.toLowerCase());
    if (lowHit !== undefined) return [lowHit, langFor(ph.toLowerCase())];

    for (const fb of ['a', `${prefs[0]}/a`, 'zh/a', 'AP', 'SP']) {
      const hit = this.phonemeToId.get(fb);
      if (hit !== undefined) return [hit, langFor(fb)];
    }
    return [0, 0];
  }

  noteToPhones(lyric: string, ruby: string, lang = 'auto'): { phones: string[]; effLang: string } {
    const rb = (ruby || '').trim();
    const defaultHanziLang: 'mandarin' | 'cantonese' =
      this.langToId.has('yue') && !this.langToId.has('zh') && !this.langToId.has('cmn') ? 'cantonese' : 'mandarin';
    let effLang: string = detectLyricLanguage(lyric, rb, lang, defaultHanziLang);

    if (rb.startsWith('p:')) {
      const toks = rb.slice(2).trim().split(/\s+/).filter(Boolean);
      if (toks.length > 0) return { phones: toks, effLang };
    }
    if (rb) {
      let body = rb;
      let outLang = effLang;
      const colon = rb.indexOf(':');
      if (colon >= 0) {
        const pref = rb.slice(0, colon).trim().toLowerCase();
        body = rb.slice(colon + 1);
        if (pref) {
          outLang = pref;
          effLang = detectLyricLanguage(body, '', pref, defaultHanziLang);
        }
      }
      const lowBody = body.trim().toLowerCase();
      const d1 = this.wordDict.get(lowBody);
      if (d1) return { phones: d1, effLang: outLang };
      if (effLang === 'cantonese') {
        const noTone = lowBody.replace(/[1-6]/g, '');
        const dYue = this.wordDict.get(noTone);
        if (dYue) return { phones: dYue, effLang: outLang };
        return { phones: splitCantonesePhones(body), effLang: outLang };
      }
      if (effLang === 'japanese') return { phones: japaneseToPhones(body), effLang: outLang };
      if (effLang === 'english') return { phones: englishToPhones(body), effLang: outLang };
      if (effLang === 'korean') return { phones: koreanToPhones(body), effLang: outLang };
      const norm = normalizePinyinSyllable(body);
      const d2 = this.wordDict.get(norm);
      if (d2) return { phones: d2, effLang: outLang };
      return { phones: splitPinyinPhones(body), effLang: outLang };
    }

    const clean = (lyric || '').replace(/[\s,.;:!?()[\]{}'"'"，。、？！：；（）【】「」『』《》…—～·]+/g, '');
    if (!clean || clean === '-') return { phones: [], effLang };
    const low = clean.toLowerCase();
    const d0 = this.wordDict.get(low);
    if (d0) return { phones: d0, effLang };

    if (effLang === 'japanese') return { phones: japaneseToPhones(clean), effLang };
    if (effLang === 'english') return { phones: englishToPhones(clean), effLang };
    if (effLang === 'korean') return { phones: koreanToPhones(clean), effLang };

    if (effLang === 'cantonese') {
      if (this.jyutpingTable) {
        for (const ch of clean) {
          const cp = ch.charCodeAt(0);
          if (cp >= CJK_START && cp < CJK_END) {
            const jp = this.jyutpingTable.lookupChar(ch);
            if (jp) {
              const noTone = jp.replace(/[1-6]$/, '');
              const dy = this.wordDict.get(jp) ?? this.wordDict.get(noTone);
              if (dy) return { phones: dy, effLang };
              return { phones: splitCantonesePhones(jp), effLang };
            }
          }
        }
      }
      return { phones: splitCantonesePhones(low), effLang };
    }

    if (this.hanziTable) {
      for (const ch of clean) {
        const cp = ch.charCodeAt(0);
        if (cp >= CJK_START && cp < CJK_END) {
          const py = this.hanziTable.lookupChar(ch);
          if (py) {
            const dh = this.wordDict.get(py);
            if (dh) return { phones: dh, effLang };
            return { phones: splitPinyinPhones(py), effLang };
          }
        }
      }
    }
    return { phones: splitPinyinPhones(low), effLang };
  }
}

export function allocatePhoneDurations(phones: string[], nFrames: number, frameSec: number): number[] {
  const k = phones.length;
  if (k <= 1) return [nFrames];
  if (nFrames <= k) return new Array<number>(nFrames).fill(1);
  if (k === 2) {
    const cons = Math.max(1, Math.min(Math.round(0.085 / frameSec), Math.floor(nFrames / 3)));
    return [cons, nFrames - cons];
  }
  let nucIdx = 1;
  for (let i = 0; i < k; i++) {
    const ph = phones[i];
    const slash = ph.indexOf('/');
    const core = (slash >= 0 ? ph.slice(slash + 1) : ph).toLowerCase();
    if (/[aeiouv]/.test(core)) {
      nucIdx = i;
      break;
    }
  }
  const shortCap = Math.max(1, Math.min(Math.round(0.065 / frameSec), Math.max(1, Math.floor(nFrames / (k + 1)))));
  const durs = new Array<number>(k).fill(shortCap);
  let nonNuc = shortCap * (k - 1);
  if (nonNuc >= nFrames) {
    durs.fill(1);
    nonNuc = k - 1;
  }
  durs[nucIdx] = nFrames - nonNuc;
  return durs;
}

export function validateSvsNotes(notes: SvsPhraseNote[]): void {
  if (!notes || notes.length === 0) throw new Error('乐句音符为空');
  if (notes.length > MAX_PHRASE_NOTES) {
    throw new Error(`单次乐句渲染音符数超过 ${MAX_PHRASE_NOTES} 上限`);
  }
  let minS = Infinity;
  let maxE = -Infinity;
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    if (!Number.isFinite(n.midi) || n.midi < 0 || n.midi > 127) {
      throw new Error(`音符 #${i} MIDI 音高非法`);
    }
    if (!Number.isFinite(n.startSec) || n.startSec < 0) {
      throw new Error(`音符 #${i} 起始时间非法`);
    }
    if (!Number.isFinite(n.durSec) || n.durSec <= 0 || n.durSec > MAX_NOTE_DUR_SEC) {
      throw new Error(`音符 #${i} 时值超出安全范围`);
    }
    if (n.startSec < minS) minS = n.startSec;
    if (n.startSec + n.durSec > maxE) maxE = n.startSec + n.durSec;
  }
  if (maxE - minS > MAX_PHRASE_SPAN_SEC) {
    throw new Error(`单次乐句跨度超过 ${MAX_PHRASE_SPAN_SEC}s 安全上限`);
  }
}

export interface OnnxInputSpec {
  name: string;
  elemType: number; // 1=FLOAT, 6=INT32, 7=INT64
  dims: Array<number | string>;
}

/**
 * Zero-dependency O(1)-weight-skipping ONNX protobuf header parser that extracts exact
 * GraphProto input names, element types, and shapes even when `onnxruntime-web` does not
 * populate `session.inputMetadata`.
 */
export function parseOnnxInputSpecs(bytes: Uint8Array): Map<string, OnnxInputSpec> {
  const out = new Map<string, OnnxInputSpec>();
  const dec = new TextDecoder('utf-8');

  const readVarint = (buf: Uint8Array, pos: number, end: number): [number, number] => {
    let val = 0;
    let shift = 0;
    let p = pos;
    while (p < end) {
      const b = buf[p++];
      if (shift < 35) val += (b & 0x7f) * Math.pow(2, shift);
      if ((b & 0x80) === 0) return [val, p];
      shift += 7;
    }
    return [val, p];
  };

  const skipField = (buf: Uint8Array, pos: number, end: number, wt: number): number => {
    if (wt === 0) return readVarint(buf, pos, end)[1];
    if (wt === 1) return Math.min(end, pos + 8);
    if (wt === 2) {
      const [len, next] = readVarint(buf, pos, end);
      return Math.min(end, next + len);
    }
    if (wt === 5) return Math.min(end, pos + 4);
    return end;
  };

  const parseDim = (buf: Uint8Array, start: number, end: number): number | string => {
    let p = start;
    while (p < end) {
      const [tag, p1] = readVarint(buf, p, end);
      const fn = tag >>> 3;
      const wt = tag & 7;
      if (fn === 1 && wt === 0) {
        const [v] = readVarint(buf, p1, end);
        return v;
      }
      if (fn === 2 && wt === 2) {
        const [len, p2] = readVarint(buf, p1, end);
        return dec.decode(buf.subarray(p2, Math.min(end, p2 + len)));
      }
      p = skipField(buf, p1, end, wt);
    }
    return -1;
  };

  const parseValueInfo = (buf: Uint8Array, start: number, end: number): OnnxInputSpec | null => {
    let name = '';
    let elemType = 1;
    const dims: Array<number | string> = [];
    let p = start;
    while (p < end) {
      const [tag, p1] = readVarint(buf, p, end);
      const fn = tag >>> 3;
      const wt = tag & 7;
      if (fn === 1 && wt === 2) {
        const [len, p2] = readVarint(buf, p1, end);
        name = dec.decode(buf.subarray(p2, Math.min(end, p2 + len)));
        p = p2 + len;
      } else if (fn === 2 && wt === 2) {
        const [tLen, tStart] = readVarint(buf, p1, end);
        const tEnd = Math.min(end, tStart + tLen);
        let tp = tStart;
        while (tp < tEnd) {
          const [ttag, tp1] = readVarint(buf, tp, tEnd);
          const tfn = ttag >>> 3;
          const twt = ttag & 7;
          if (tfn === 1 && twt === 2) {
            const [ttLen, ttStart] = readVarint(buf, tp1, tEnd);
            const ttEnd = Math.min(tEnd, ttStart + ttLen);
            let q = ttStart;
            while (q < ttEnd) {
              const [qtag, q1] = readVarint(buf, q, ttEnd);
              const qfn = qtag >>> 3;
              const qwt = qtag & 7;
              if (qfn === 1 && qwt === 0) {
                const [et, q2] = readVarint(buf, q1, ttEnd);
                elemType = et;
                q = q2;
              } else if (qfn === 2 && qwt === 2) {
                const [sLen, sStart] = readVarint(buf, q1, ttEnd);
                const sEnd = Math.min(ttEnd, sStart + sLen);
                let sp = sStart;
                while (sp < sEnd) {
                  const [stag, sp1] = readVarint(buf, sp, sEnd);
                  const sfn = stag >>> 3;
                  const swt = stag & 7;
                  if (sfn === 1 && swt === 2) {
                    const [dLen, dStart] = readVarint(buf, sp1, sEnd);
                    const dEnd = Math.min(sEnd, dStart + dLen);
                    dims.push(parseDim(buf, dStart, dEnd));
                    sp = dEnd;
                  } else {
                    sp = skipField(buf, sp1, sEnd, swt);
                  }
                }
                q = sEnd;
              } else {
                q = skipField(buf, q1, ttEnd, qwt);
              }
            }
            tp = ttEnd;
          } else {
            tp = skipField(buf, tp1, tEnd, twt);
          }
        }
        p = tEnd;
      } else {
        p = skipField(buf, p1, end, wt);
      }
    }
    return name ? { name, elemType, dims } : null;
  };

  let p = 0;
  const end = bytes.length;
  while (p < end) {
    const [tag, p1] = readVarint(bytes, p, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 7 && wt === 2) {
      const [gLen, gStart] = readVarint(bytes, p1, end);
      const gEnd = Math.min(end, gStart + gLen);
      let gp = gStart;
      while (gp < gEnd) {
        const [gtag, gp1] = readVarint(bytes, gp, gEnd);
        const gfn = gtag >>> 3;
        const gwt = gtag & 7;
        if (gfn === 11 && gwt === 2) {
          const [vLen, vStart] = readVarint(bytes, gp1, gEnd);
          const vEnd = Math.min(gEnd, vStart + vLen);
          const spec = parseValueInfo(bytes, vStart, vEnd);
          if (spec) out.set(spec.name, spec);
          gp = vEnd;
        } else {
          gp = skipField(bytes, gp1, gEnd, gwt);
        }
      }
      break;
    }
    p = skipField(bytes, p1, end, wt);
  }
  return out;
}

export function buildPcm16MonoWav(samples: Float32Array, sampleRate: number): ArrayBuffer {
  const n = samples.length;
  let peak = 0;
  for (let i = 0; i < n; i++) {
    const v = Number.isFinite(samples[i]) ? samples[i] : 0;
    const a = Math.abs(v);
    if (a > peak) peak = a;
  }
  const scale = peak > 0.98 && Number.isFinite(peak) ? 0.95 / peak : 1.0;
  const dataBytes = n * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const dv = new DataView(buf);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  dv.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * 2, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  writeStr(36, 'data');
  dv.setUint32(40, dataBytes, true);
  for (let i = 0; i < n; i++) {
    const v = Number.isFinite(samples[i]) ? samples[i] : 0;
    const s16 = Math.max(-32768, Math.min(32767, Math.round(v * scale * 32767)));
    dv.setInt16(44 + i * 2, s16, true);
  }
  return buf;
}
