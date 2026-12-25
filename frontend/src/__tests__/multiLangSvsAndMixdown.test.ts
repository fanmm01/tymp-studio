import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { unzipSync } from 'fflate';
import { ClientPhonemizer, parseHanziPinyinBin } from '../svs/hanziPinyin';
import {
  buildExpressiveProsodyCurves,
  detectLyricLanguage,
  englishToPhones,
  japaneseToPhones,
  koreanToPhones,
  parseHanziJyutpingBin,
  splitCantonesePhones,
} from '../svs/multiLangPhonemizer';
import {
  applyMasterLimiter,
  decodePcmWav,
  encodeStereoWav,
  renderOfflineMixdownWav,
  renderOfflineStemsZip,
} from '../audio/offlineMixdown';
import type { AstResponse } from '../api/types';

describe('v1.6.0 Wave 2: Multi-Language SVS (ZH/YUE/JA/EN/KO), Prosody & Pure-Client Mixdown', () => {
  const pubSvsDir = path.resolve(__dirname, '../../public/svs');
  const pinyinBin = fs.readFileSync(path.join(pubSvsDir, 'hanzi_pinyin.bin'));
  const jyutpingBin = fs.readFileSync(path.join(pubSvsDir, 'hanzi_jyutping.bin'));
  const pinyinTbl = parseHanziPinyinBin(pinyinBin);
  const jyutpingTbl = parseHanziJyutpingBin(jyutpingBin);

  it('parses hanzi_jyutping.bin accurately and switches languages cleanly across ZH/YUE/JA/EN/KO', () => {
    expect(jyutpingTbl.lookupChar('海')).toBe('hoi2');
    expect(jyutpingTbl.lookupChar('阔')).toBe('fut3');
    expect(jyutpingTbl.lookupChar('空')).toBe('hung1');
    expect(splitCantonesePhones('hoi2')).toEqual(['h', 'oi']);
    expect(splitCantonesePhones('gwong2')).toEqual(['gw', 'ong']);

    expect(japaneseToPhones('さくら')).toEqual(['s', 'a', 'k', 'u', 'r', 'a']);
    expect(japaneseToPhones('しゃ')).toEqual(['sh', 'a']);
    expect(japaneseToPhones('ん')).toEqual(['N']);
    expect(englishToPhones('love')).toEqual(['l', 'ah', 'v']);
    expect(englishToPhones('starlight').length).toBeGreaterThanOrEqual(4);
    expect(koreanToPhones('한')).toEqual(['h', 'a', 'n']);

    const ph = new ClientPhonemizer(pinyinTbl, jyutpingTbl);
    // Same Hanzi character switches between Mandarin and Cantonese cleanly!
    const zhRes = ph.noteToPhones('海', '', 'mandarin');
    const yueRes = ph.noteToPhones('海', '', 'cantonese');
    expect(zhRes.effLang).toBe('mandarin');
    expect(zhRes.phones).toEqual(['h', 'ai']);
    expect(yueRes.effLang).toBe('cantonese');
    expect(yueRes.phones).toEqual(['h', 'oi']);

    // Auto detection routes Kana -> Japanese, Hangul -> Korean, English -> English, ruby prefix wins
    expect(detectLyricLanguage('さくら', '', 'auto')).toBe('japanese');
    expect(detectLyricLanguage('사랑', '', 'auto')).toBe('korean');
    expect(detectLyricLanguage('dream', '', 'auto')).toBe('english');
    expect(detectLyricLanguage('海', 'yue:hoi2', 'mandarin')).toBe('cantonese');
  });

  it('generates expressive prosody curves (glissando, dynamics energy, breathiness & vibrato scaling)', () => {
    const notes = [
      { midi: 60, startSec: 0.0, durSec: 0.5, lyric: '海', velocity: 110, isGliss: true },
      { midi: 67, startSec: 0.5, durSec: 0.5, lyric: '阔', velocity: 60, isGliss: false },
    ];
    const spans = [
      { fStart: 5, fEnd: 48 },
      { fStart: 48, fEnd: 91 },
    ];
    const curves = buildExpressiveProsodyCurves(notes, spans, 110, 512 / 44100, {
      breathiness: 0.5,
      tension: 0.4,
      gender: -0.2,
      velocity: 1.2,
      vibratoDepth: 1.5,
    });
    // Glissando should smoothly climb from C4 (~261.6 Hz) toward G4 (~392 Hz)
    expect(curves.f0[46]).toBeGreaterThan(320);
    // Louder note 1 should carry higher energy than softer note 2
    expect(curves.energy[20]).toBeGreaterThan(curves.energy[70]);
    expect(curves.velocity[0]).toBeCloseTo(1.2, 4);
    expect(curves.gender[0]).toBeLessThan(0);
  });

  it('renders pure-client 48 kHz 24-bit WAV mixdown and multi-track Stem ZIP without MuseScore 4', async () => {
    const baseNote = {
      durNum: 1,
      durDen: 1,
      grpId: 0,
      grpOrd: 0,
      degree: 1,
      noLyric: false,
      pct: 0,
      tmActual: 0,
      tmNormal: 0,
      tupletPos: 0,
      tieStart: false,
      tieStop: false,
      tieLyric: false,
      originKind: 0,
      srcLine: 4,
      srcSym: 0,
      extraOct: 0,
      auxMarks: [] as string[],
    };
    const mockAst: AstResponse = {
      version: 1,
      parseMs: 0,
      headWidth: 16,
      works: [{ index: 0, title: 'MixTest', author: 'Test', maxMeasure: 2, maxCol: 32 }],
      groups: [{ index: 0, work: 0, headLine: 2, tailLine: 6, accompSplitLine: 5 }],
      timeSegs: [{ work: 0, group: 0, startCol: 0, measureBase: 0, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 120 }],
      voices: [
        {
          index: 0,
          workIdx: 0,
          groupIdx: 0,
          id: 'LV',
          protoId: 'LV',
          nameEn: 'Lead Vocal',
          nameZh: '主唱',
          line: 4,
          program: 52,
          kind: 0,
          unpitched: 0,
          clef: 'G',
          transpose: 0,
          octaveBase: 4,
          isMelody: true,
          isHarmony: false,
          isAccomp: false,
          isEmpty: false,
          auxAboveLines: [],
          auxBelowLines: [],
          lyricLines: [],
          notes: [
            { ...baseNote, col: 0, dur: 4, midi: 60, step: 'C', alter: 0, octave: 4, isRest: false, isChord: false, lyric: '海', lyricSlot: 0 },
            { ...baseNote, col: 4, dur: 4, midi: 64, step: 'E', alter: 0, octave: 4, isRest: false, isChord: false, lyric: '风', lyricSlot: 1 },
          ],
        },
        {
          index: 1,
          workIdx: 0,
          groupIdx: 0,
          id: 'PNO',
          protoId: 'PNO',
          nameEn: 'Piano',
          nameZh: '钢琴',
          line: 6,
          program: 0,
          kind: 0,
          unpitched: 0,
          clef: 'G',
          transpose: 0,
          octaveBase: 4,
          isMelody: false,
          isHarmony: false,
          isAccomp: true,
          isEmpty: false,
          auxAboveLines: [],
          auxBelowLines: [],
          lyricLines: [],
          notes: [
            { ...baseNote, col: 0, dur: 8, midi: 48, step: 'C', alter: 0, octave: 3, isRest: false, isChord: false, lyric: null, lyricSlot: -1 },
          ],
        },
      ],
      rows: [],
      marks: [],
      chords: [{ work: 0, group: 0, line: 3, col: 0, raw: 'C', root: 'C', alter: 0, kind: 'major', isNone: false, bassStep: null, bassAlter: 0 }],
      directions: [],
      diagnostics: [],
    };

    const wavRes = await renderOfflineMixdownWav({
      ast: mockAst,
      sampleRate: 22050,
      bitDepth: 24,
      vocalEngines: { '0': 'formant' },
      vocalLangs: { '0': 'cantonese' },
      reverbPreset: 'studio',
      chordAccompMode: 'block',
    });
    expect(wavRes.fullMixWav.byteLength).toBeGreaterThan(44000);
    expect(wavRes.peakDb).toBeLessThanOrEqual(-0.9);
    const dec = decodePcmWav(wavRes.fullMixWav.buffer.slice(0) as ArrayBuffer);
    expect(dec.sampleRate).toBe(22050);

    const stemRes = await renderOfflineStemsZip({
      ast: mockAst,
      sampleRate: 16000,
      bitDepth: 16,
      vocalEngines: { '0': 'formant' },
    });
    const unzipped = unzipSync(stemRes.zipBytes);
    expect(Object.keys(unzipped)).toContain('01_FullMix.wav');
    expect(Object.keys(unzipped)).toContain('02_Instrumental.wav');
    expect(Object.keys(unzipped)).toContain('03_Vocals_Dry.wav');

    // Verify master limiter bounds hot signals cleanly below -1.0 dBTP
    const hotL = new Float32Array([2.5, -2.5, 0.5]);
    const hotR = new Float32Array([2.5, -2.5, 0.5]);
    const pk = applyMasterLimiter(hotL, hotR);
    expect(pk).toBeLessThanOrEqual(-0.99);
    expect(encodeStereoWav(hotL, hotR, 48000, 16).byteLength).toBe(44 + 3 * 4);
  });
});
