/**
 * Pure WebAudio 3-Formant Offline Singing Voice Synthesizer (Apache-2.0).
 * Works 100% offline with zero voicebank downloads on Desktop, PWA, and Android/iOS APK,
 * mapping pinyin / inline [ruby] / Cantonese / Japanese / English lyrics to sung vowel formants.
 */

export type SingingVowel = 'a' | 'e' | 'i' | 'o' | 'u' | 'v';

interface FormantTriple {
  f1: number;
  f2: number;
  f3: number;
  g1: number;
  g2: number;
  g3: number;
}

const VOWEL_FORMANTS: Record<SingingVowel, FormantTriple> = {
  a: { f1: 730, f2: 1120, f3: 2520, g1: 1.0, g2: 0.62, g3: 0.24 },
  e: { f1: 520, f2: 1860, f3: 2560, g1: 0.9, g2: 0.68, g3: 0.28 },
  i: { f1: 300, f2: 2280, f3: 3020, g1: 0.85, g2: 0.62, g3: 0.30 },
  o: { f1: 540, f2: 860, f3: 2420, g1: 1.0, g2: 0.54, g3: 0.20 },
  u: { f1: 320, f2: 880, f3: 2260, g1: 0.95, g2: 0.48, g3: 0.18 },
  v: { f1: 330, f2: 1920, f3: 2400, g1: 0.88, g2: 0.58, g3: 0.24 },
};

// Lightweight common Hanzi -> vowel hints for zero-dependency offline Chinese vowel realism
const COMMON_HANZI_VOWEL: Record<string, SingingVowel> = {
  '啊': 'a', '爱': 'a', '安': 'a', '白': 'a', '海': 'a', '来': 'a', '花': 'a', '夏': 'a', '光': 'a', '长': 'a', '唱': 'a', '望': 'a', '浪': 'a', '山': 'a', '天': 'a', '看': 'a', '蓝': 'a', '慢': 'a', '漫': 'a', '南': 'a', '晚': 'a', '暖': 'a', '开': 'a', '在': 'a', '太': 'a', '阳': 'a',
  '的': 'e', '了': 'e', '着': 'e', '得': 'e', '歌': 'e', '河': 'e', '夜': 'e', '雪': 'e', '月': 'e', '风': 'e', '梦': 'e', '声': 'e', '灯': 'e', '城': 'e', '尘': 'e', '人': 'e', '深': 'e', '生': 'e', '冷': 'e', '飞': 'e', '泪': 'e', '谁': 'e', '美': 'e', '黑': 'e',
  '一': 'i', '你': 'i', '里': 'i', '起': 'i', '轻': 'i', '星': 'i', '心': 'i', '听': 'i', '明': 'i', '清': 'i', '情': 'i', '晴': 'i', '停': 'i', '影': 'i', '银': 'i', '云': 'i', '雨': 'v', '去': 'v', '曲': 'v', '许': 'v', '语': 'v', '绿': 'v',
  '我': 'o', '过': 'o', '落': 'o', '多': 'o', '说': 'o', '火': 'o', '破': 'o', '错': 'o', '空': 'o', '冬': 'o', '红': 'o', '东': 'o', '痛': 'o', '同': 'o', '懂': 'o', '走': 'o', '手': 'o', '头': 'o', '后': 'o', '流': 'o', '秋': 'o', '游': 'o',
  '不': 'u', '无': 'u', '路': 'u', '树': 'u', '处': 'u', '初': 'u', '出': 'u', '书': 'u', '苦': 'u', '独': 'u', '孤': 'u', '故': 'u', '湖': 'u', '雾': 'u', '暮': 'u', '步': 'u', '度': 'u', '住': 'u', '入': 'u', '如': 'u',
};

const TONE_MAP: Record<string, string> = {
  'ā': 'a', 'á': 'a', 'ǎ': 'a', 'à': 'a',
  'ē': 'e', 'é': 'e', 'ě': 'e', 'è': 'e',
  'ī': 'i', 'í': 'i', 'ǐ': 'i', 'ì': 'i',
  'ō': 'o', 'ó': 'o', 'ǒ': 'o', 'ò': 'o',
  'ū': 'u', 'ú': 'u', 'ǔ': 'u', 'ù': 'u',
  'ǖ': 'v', 'ǘ': 'v', 'ǚ': 'v', 'ǜ': 'v', 'ü': 'v',
};

function stripTones(s: string): string {
  return s.toLowerCase().replace(/[āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜü]/g, (m) => TONE_MAP[m] ?? m);
}

/**
 * Infers the primary singing vowel (`a`/`e`/`i`/`o`/`u`/`v`) from a note's lyric and optional ruby annotation.
 */
export function detectVowelFromLyric(
  lyric?: string | null,
  ruby?: string | null,
  lang?: string | null
): SingingVowel {
  const rb = (ruby || '').trim();
  const src = rb ? (rb.includes(':') ? rb.slice(rb.indexOf(':') + 1) : rb) : (lyric || '').trim();
  const norm = stripTones(src);
  const effLang = (lang || 'auto').toLowerCase();

  // Japanese Kana explicit vowel mapping (あいうえお行)
  if (effLang === 'japanese' || effLang === 'ja' || /[\u3040-\u30ff]/.test(src)) {
    const last = src.slice(-1);
    if (/[あかさたなはまやらわがざだばぱぁゃアカサタナハマヤラワガザダバパァャ]/.test(last)) return 'a';
    if (/[いきしちにひみりぎじぢびぴぃイキシチニヒミリギジヂビピィ]/.test(last)) return 'i';
    if (/[うくすつぬふむゆるぐずづぶぷぅゅウクスツヌフムユルグズヅブプゥュ]/.test(last)) return 'u';
    if (/[えけせてねへめれげぜでべぺぇエケセテネヘメレゲゼデベペェ]/.test(last)) return 'e';
    if (/[おこそとのほもよろをごぞどぼぽぉょオコソトノホモヨロヲゴゾドボポォョ]/.test(last)) return 'o';
  }

  // Korean Hangul medial vowel extraction
  if (effLang === 'korean' || effLang === 'ko' || /[\uac00-\ud7af]/.test(src)) {
    for (const ch of src) {
      const cp = ch.charCodeAt(0);
      if (cp >= 0xac00 && cp <= 0xd7a3) {
        const med = Math.floor(((cp - 0xac00) % 588) / 28);
        if (med === 0 || med === 2 || med === 9) return 'a';
        if (med === 1 || med === 3 || med === 4 || med === 5 || med === 6 || med === 7 || med === 10 || med === 14 || med === 15) return 'e';
        if (med === 8 || med === 11 || med === 12) return 'o';
        if (med === 13 || med === 17 || med === 18) return 'u';
        return 'i';
      }
    }
  }

  // Check explicit vowel letters in ruby / romanized / English text (priority: a > o > e > v > u > i)
  if (/[a]/.test(norm)) return 'a';
  if (/[o]/.test(norm)) return 'o';
  if (/[e]/.test(norm)) return 'e';
  if (/[v]/.test(norm) || /(?:^|[\s:])[jqxy]u(?![ao])/.test(norm)) return 'v';
  if (/[u]/.test(norm)) return 'u';
  if (/[i]/.test(norm)) return 'i';

  // Common Hanzi lookup for zero-download offline Chinese lyrics
  for (const ch of src) {
    const hit = COMMON_HANZI_VOWEL[ch];
    if (hit) return hit;
  }

  // Deterministic pleasant vowel rotation for unmapped Hanzi (favoring warm open vowels a/o/e/i)
  if (src.length > 0) {
    const cp = src.codePointAt(0) ?? 0;
    const table: SingingVowel[] = ['a', 'e', 'i', 'o', 'a', 'u', 'e'];
    return table[cp % table.length];
  }
  return 'a';
}

export interface FormantNoteOptions {
  midi: number;
  startTime: number;
  durationSec: number;
  velocity: number; // 0..127
  gainScale?: number;
  pan?: number;
  lyric?: string | null;
  ruby?: string | null;
  lang?: string | null;
  vibratoDepth?: number;
}

/**
 * Schedules a single expressive 3-formant sung note on WebAudio `AudioContext`.
 */
export function scheduleFormantVocalNote(
  ctx: AudioContext,
  destination: AudioNode,
  opts: FormantNoteOptions
): { stop: (when?: number) => void } {
  const freq = 440 * Math.pow(2, (opts.midi - 69) / 12);
  const vowel = detectVowelFromLyric(opts.lyric, opts.ruby, opts.lang);
  const f = VOWEL_FORMANTS[vowel];
  const t0 = Math.max(ctx.currentTime, opts.startTime);
  const isCantoneseChecked =
    (opts.lang === 'cantonese' || opts.lang === 'yue' || (opts.ruby || '').startsWith('yue:')) &&
    /[ptk][1-6]?$/i.test((opts.ruby || '').replace(/^[^:]*:/, '').trim());
  const dur = isCantoneseChecked ? Math.max(0.05, Math.min(opts.durationSec, 0.24)) : Math.max(0.05, opts.durationSec);
  const peakGain = Math.min(0.42, (opts.velocity / 127) * 0.34 * (opts.gainScale ?? 1));

  // Glottal source: bright sawtooth + warm fundamental triangle
  const saw = ctx.createOscillator();
  saw.type = 'sawtooth';
  saw.frequency.setValueAtTime(freq, t0);

  const fund = ctx.createOscillator();
  fund.type = 'triangle';
  fund.frequency.setValueAtTime(freq, t0);

  const fundGain = ctx.createGain();
  fundGain.gain.value = 0.28;

  // Natural singing vibrato (5.5 Hz, softly fading in after 140 ms, scaled by vibratoDepth)
  const vibScale = opts.vibratoDepth === undefined ? 1 : Math.max(0, Math.min(2, opts.vibratoDepth));
  const vibOsc = ctx.createOscillator();
  vibOsc.type = 'sine';
  vibOsc.frequency.setValueAtTime(5.5, t0);
  const vibDepth = ctx.createGain();
  vibDepth.gain.setValueAtTime(0, t0);
  if (dur >= 0.28 && vibScale > 0.01) {
    const onset = t0 + 0.14;
    vibDepth.gain.setValueAtTime(0, onset);
    vibDepth.gain.linearRampToValueAtTime(freq * 0.011 * vibScale, Math.min(t0 + dur * 0.7, onset + 0.18));
  }
  vibOsc.connect(vibDepth);
  vibDepth.connect(saw.frequency);
  vibDepth.connect(fund.frequency);

  // 3 parallel bandpass formant resonators (F1, F2, F3)
  const makeFormant = (cf: number, q: number, g: number) => {
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(Math.min(cf, ctx.sampleRate * 0.42), t0);
    bp.Q.setValueAtTime(q, t0);
    const gn = ctx.createGain();
    gn.gain.value = g;
    saw.connect(bp);
    bp.connect(gn);
    return gn;
  };

  const b1 = makeFormant(f.f1, 7.5, f.g1);
  const b2 = makeFormant(f.f2, 9.0, f.g2);
  const b3 = makeFormant(f.f3, 10.5, f.g3);

  const env = ctx.createGain();
  const attack = Math.min(0.045, dur * 0.25);
  const release = Math.min(0.11, Math.max(0.035, dur * 0.2));
  env.gain.setValueAtTime(0.0001, t0);
  env.gain.linearRampToValueAtTime(peakGain, t0 + attack);
  env.gain.setValueAtTime(peakGain * 0.88, t0 + Math.max(attack + 0.01, dur - release));
  env.gain.exponentialRampToValueAtTime(0.0001, t0 + dur + 0.06);

  b1.connect(env);
  b2.connect(env);
  b3.connect(env);
  fund.connect(fundGain);
  fundGain.connect(env);

  if (typeof ctx.createStereoPanner === 'function' && opts.pan) {
    const panner = ctx.createStereoPanner();
    panner.pan.setValueAtTime(Math.max(-1, Math.min(1, opts.pan)), t0);
    env.connect(panner);
    panner.connect(destination);
  } else {
    env.connect(destination);
  }

  const stopAt = t0 + dur + 0.08;
  saw.start(t0);
  fund.start(t0);
  vibOsc.start(t0);
  saw.stop(stopAt);
  fund.stop(stopAt);
  vibOsc.stop(stopAt);

  return {
    stop(when?: number) {
      const w = when ?? ctx.currentTime;
      try {
        env.gain.cancelScheduledValues(w);
        env.gain.setTargetAtTime(0.0001, w, 0.015);
        saw.stop(w + 0.05);
        fund.stop(w + 0.05);
        vibOsc.stop(w + 0.05);
      } catch {
        // already stopped
      }
    },
  };
}
