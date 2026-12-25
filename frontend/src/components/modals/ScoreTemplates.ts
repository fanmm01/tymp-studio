/**
 * Built-in arranging templates for New Score Wizard.
 * Each template generates valid, spec-compliant `.tymp` text verified against C99 & WASM core.
 */
import { generateNewScoreText } from '../../api/backend';

export interface ScoreTemplateSpec {
  id: string;
  name: string;
  desc: string;
  key: string;
  beats: number;
  beatType: number;
  tempo: number;
  build: (opts: { title: string; author: string; key: string; beats: number; beatType: number; tempo: number }) => string;
}

function injectMusicIntoLine(doc: string, headMatch: string, music: string): string {
  const lines = doc.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const barIdx = lines[i].indexOf('||');
    if (barIdx < 0) continue;
    if (lines[i].slice(0, barIdx).includes(headMatch)) {
      lines[i] = lines[i].slice(0, barIdx + 2) + music;
      break;
    }
  }
  return lines.join('\n');
}

export const SCORE_TEMPLATES: ScoreTemplateSpec[] = [
  {
    id: 'pop-vocal-piano',
    name: '流行主唱 + 钢琴',
    desc: '主唱旋律 + 歌词行 + 和弦行 + 钢琴左右手（4 小节标准起稿）',
    key: 'C',
    beats: 4,
    beatType: 4,
    tempo: 92,
    build: ({ title, author, key, beats, beatType, tempo }) => {
      let doc = generateNewScoreText({
        title,
        author: author || 'Composer',
        key,
        beats,
        beatType,
        tempo,
        measures: 4,
        harmonies: 0,
        melodyOct: 4,
        instruments: [
          { id: 'PNO_R', name: 'Acoustic Grand Piano', program: 1, octave: 4 },
          { id: 'PNO_L', name: 'Acoustic Grand Piano', program: 1, octave: 3 },
        ],
      });
      doc = injectMusicIntoLine(doc, 'chords,eg.', 'C               Am              F               G               ');
      doc = injectMusicIntoLine(doc, '/*LV.', '1   2   3   5   6   5   3   2   1   -   -   -   0               ');
      doc = injectMusicIntoLine(doc, '/*lyrics*/', '微  风  轻  轻  吹  过  山  岗  啊                              ');
      doc = injectMusicIntoLine(doc, ':PNO_R<', '1   3   5   3   6   1   3   1   4   6   1   6   5   7   2   7   ');
      doc = injectMusicIntoLine(doc, ':PNO_L<', '1               6               4               5               ');
      return doc;
    },
  },
  {
    id: 'string-quartet',
    name: '弦乐四重奏',
    desc: '第一/二小提琴 + 中提琴 + 大提琴四声部总谱',
    key: 'G',
    beats: 3,
    beatType: 4,
    tempo: 84,
    build: ({ title, author, key, beats, beatType, tempo }) => {
      let doc = generateNewScoreText({
        title,
        author: author || 'Composer',
        key,
        beats,
        beatType,
        tempo,
        measures: 4,
        harmonies: 0,
        melodyOct: 5,
        instruments: [
          { id: 'VLN1', name: 'Violin', program: 41, octave: 5 },
          { id: 'VLN2', name: 'Violin', program: 41, octave: 4 },
          { id: 'VLA', name: 'Viola', program: 42, octave: 4 },
          { id: 'VLC', name: 'Cello', program: 43, octave: 3 },
        ],
      });
      doc = injectMusicIntoLine(doc, '/*LV.', '1   3   5   3   2   5   1   -   -   0           ');
      doc = injectMusicIntoLine(doc, ':VLN1<', '5   3   1   5   4   2   3   -   -   0           ');
      doc = injectMusicIntoLine(doc, ':VLN2<', '3   1   3   2   7   2   1   -   -   0           ');
      doc = injectMusicIntoLine(doc, ':VLA<', '1   5   1   7   5   7   5   -   -   0           ');
      doc = injectMusicIntoLine(doc, ':VLC<', '1           5           1           0           ');
      return doc;
    },
  },
  {
    id: 'modern-band',
    name: '现代流行乐队',
    desc: '主唱 + 和声 + 和弦 + 民谣吉他 + 钢琴 + 电贝斯',
    key: 'D',
    beats: 4,
    beatType: 4,
    tempo: 118,
    build: ({ title, author, key, beats, beatType, tempo }) => {
      let doc = generateNewScoreText({
        title,
        author: author || 'Composer',
        key,
        beats,
        beatType,
        tempo,
        measures: 4,
        harmonies: 1,
        melodyOct: 4,
        instruments: [
          { id: 'AGT', name: 'Acoustic Guitar (steel)', program: 26, octave: 4 },
          { id: 'PNO', name: 'Acoustic Grand Piano', program: 1, octave: 4 },
          { id: 'EBS', name: 'Electric Bass (finger)', program: 34, octave: 2 },
        ],
      });
      doc = injectMusicIntoLine(doc, 'chords,eg.', 'D               A               Bm              G               ');
      doc = injectMusicIntoLine(doc, '/*LV.', '1   3   5   3   2   5   7   5   6   3   5   3   4   6   5   -   ');
      doc = injectMusicIntoLine(doc, '[/*Harmony*/', '3   5   1   5   5   7   2   7   1   5   3   5   6   1   7   -   ');
      doc = injectMusicIntoLine(doc, ':AGT<', '1   5   3   5   5   2   7   2   6   3   1   3   4   1   6   1   ');
      doc = injectMusicIntoLine(doc, ':PNO<', '1       5       5       2       6       3       4       1       ');
      doc = injectMusicIntoLine(doc, ':EBS<', '1               5               6               4               ');
      return doc;
    },
  },
  {
    id: 'acappella-satb',
    name: '四部人声（阿卡贝拉）',
    desc: '主唱 S + 和声 A / T / B 四声部人声合唱框架',
    key: 'F',
    beats: 4,
    beatType: 4,
    tempo: 88,
    build: ({ title, author, key, beats, beatType, tempo }) => {
      let doc = generateNewScoreText({
        title,
        author: author || 'Composer',
        key,
        beats,
        beatType,
        tempo,
        measures: 4,
        harmonies: 3,
        melodyOct: 4,
        instruments: [
          { id: 'V_BASS', name: 'Voice Oohs', program: 54, octave: 2 },
        ],
      });
      doc = injectMusicIntoLine(doc, '/*LV.', '5   3   1   2   3   5   6   5   4   3   2   1   5   -   -   -   ');
      doc = injectMusicIntoLine(doc, ':V_BASS<', '1               6               4               5               ');
      return doc;
    },
  },
];
