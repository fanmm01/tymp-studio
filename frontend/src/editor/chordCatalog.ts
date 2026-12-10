export type ChordCategory = 'triad' | 'sus-add' | 'sixth' | 'seventh' | 'extended' | 'altered';

export const CHORD_CATEGORY_META: { id: ChordCategory; label: string }[] = [
  { id: 'triad', label: '三和弦·强力' },
  { id: 'sus-add', label: '挂留·加音' },
  { id: 'sixth', label: '六和弦·六九' },
  { id: 'seventh', label: '七和弦全系' },
  { id: 'extended', label: '九·十一·十三' },
  { id: 'altered', label: '变化属和弦' },
];

export interface ChordQualitySpec {
  suffix: string;
  aliases?: string[];
  label: string;
  category: ChordCategory;
  intervals: number[]; // semitones relative to root
  musicxmlKind: string;
  desc: string;
  common?: boolean;
}

export const SEMI_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;
export const SEMI_FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'] as const;

export const CHORD_ROOTS_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'Bb', 'B'] as const;
export const CHORD_ROOTS_FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'] as const;

const STEP_SEMI: Record<string, number> = {
  C: 0,
  D: 2,
  E: 4,
  F: 5,
  G: 7,
  A: 9,
  B: 11,
};

/**
 * Authoritative v1.3 chord quality catalog (mirrors `core/tympUtils.c` 1:1).
 * Legacy rule preservation:
 * - `maj` (bare triad) = augmented triad (0, 4, 8)
 * - `min` (bare triad) = diminished triad (0, 3, 6)
 * - `min7` / `m7b5` / `ø7` = half-diminished 7th (0, 3, 6, 10)
 * - `dim7` / `o7` / `°7` = full diminished 7th (0, 3, 6, 9)
 */
export const CHORD_CATALOG: ChordQualitySpec[] = [
  // 1. Triads & Power
  { suffix: '', label: '大三', category: 'triad', intervals: [0, 4, 7], musicxmlKind: 'major', desc: 'Major triad', common: true, aliases: ['M', 'maj3'] },
  { suffix: 'm', label: '小三', category: 'triad', intervals: [0, 3, 7], musicxmlKind: 'minor', desc: 'Minor triad', common: true },
  { suffix: 'dim', label: '减三', category: 'triad', intervals: [0, 3, 6], musicxmlKind: 'diminished', desc: 'Diminished triad (别名 min/o)', common: true, aliases: ['min', 'o', '°'] },
  { suffix: 'aug', label: '增三', category: 'triad', intervals: [0, 4, 8], musicxmlKind: 'augmented', desc: 'Augmented triad (别名 maj/+)', common: true, aliases: ['maj', '+'] },
  { suffix: '5', label: '强力五度', category: 'triad', intervals: [0, 7], musicxmlKind: 'power', desc: 'Power chord (omit3)', common: true, aliases: ['omit3'] },
  { suffix: 'b5', label: '大三降五', category: 'triad', intervals: [0, 4, 6], musicxmlKind: 'major', desc: 'Major flat-5', aliases: ['(b5)'] },

  // 2. Suspended & Added-tone
  { suffix: 'sus2', label: '挂二', category: 'sus-add', intervals: [0, 2, 7], musicxmlKind: 'suspended-second', desc: 'Suspended 2nd', common: true },
  { suffix: 'sus4', label: '挂四', category: 'sus-add', intervals: [0, 5, 7], musicxmlKind: 'suspended-fourth', desc: 'Suspended 4th', common: true, aliases: ['sus'] },
  { suffix: 'sus2sus4', label: '双挂留', category: 'sus-add', intervals: [0, 2, 5, 7], musicxmlKind: 'suspended-fourth', desc: 'Suspended 2nd & 4th', aliases: ['sus4sus2'] },
  { suffix: 'add2', label: '加二', category: 'sus-add', intervals: [0, 2, 4, 7], musicxmlKind: 'major', desc: 'Major add 2' },
  { suffix: 'madd2', label: '小加二', category: 'sus-add', intervals: [0, 2, 3, 7], musicxmlKind: 'minor', desc: 'Minor add 2' },
  { suffix: 'add4', label: '加四', category: 'sus-add', intervals: [0, 4, 5, 7], musicxmlKind: 'major', desc: 'Major add 4' },
  { suffix: 'madd4', label: '小加四', category: 'sus-add', intervals: [0, 3, 5, 7], musicxmlKind: 'minor', desc: 'Minor add 4' },
  { suffix: 'add9', label: '加九', category: 'sus-add', intervals: [0, 4, 7, 14], musicxmlKind: 'major', desc: 'Major add 9', common: true },
  { suffix: 'madd9', label: '小加九', category: 'sus-add', intervals: [0, 3, 7, 14], musicxmlKind: 'minor', desc: 'Minor add 9', common: true },
  { suffix: 'add11', label: '加十一', category: 'sus-add', intervals: [0, 4, 7, 17], musicxmlKind: 'major', desc: 'Major add 11' },
  { suffix: 'madd11', label: '小加十一', category: 'sus-add', intervals: [0, 3, 7, 17], musicxmlKind: 'minor', desc: 'Minor add 11' },
  { suffix: 'add#11', label: '加升十一', category: 'sus-add', intervals: [0, 4, 7, 18], musicxmlKind: 'major', desc: 'Major add #11 (Lydian)' },

  // 3. Sixth & 6/9
  { suffix: '6', label: '大六', category: 'sixth', intervals: [0, 4, 7, 9], musicxmlKind: 'major-sixth', desc: 'Major 6th', common: true },
  { suffix: 'm6', label: '小六', category: 'sixth', intervals: [0, 3, 7, 9], musicxmlKind: 'minor-sixth', desc: 'Minor 6th', common: true },
  { suffix: '6/9', label: '大六九', category: 'sixth', intervals: [0, 4, 7, 9, 14], musicxmlKind: 'major-sixth', desc: 'Major 6/9', common: true, aliases: ['69'] },
  { suffix: 'm6/9', label: '小六九', category: 'sixth', intervals: [0, 3, 7, 9, 14], musicxmlKind: 'minor-sixth', desc: 'Minor 6/9', aliases: ['m69'] },

  // 4. Seventh Chords (Full Family)
  { suffix: '7', label: '属七', category: 'seventh', intervals: [0, 4, 7, 10], musicxmlKind: 'dominant', desc: 'Dominant 7th', common: true },
  { suffix: 'maj7', label: '大七', category: 'seventh', intervals: [0, 4, 7, 11], musicxmlKind: 'major-seventh', desc: 'Major 7th', common: true, aliases: ['M7', 'Δ7', 'Δ'] },
  { suffix: 'm7', label: '小七', category: 'seventh', intervals: [0, 3, 7, 10], musicxmlKind: 'minor-seventh', desc: 'Minor 7th', common: true },
  { suffix: 'mM7', label: '小大七', category: 'seventh', intervals: [0, 3, 7, 11], musicxmlKind: 'major-minor', desc: 'Minor-Major 7th', common: true, aliases: ['mmaj7', 'm(maj7)', 'mΔ7'] },
  { suffix: 'dim7', label: '全减七', category: 'seventh', intervals: [0, 3, 6, 9], musicxmlKind: 'diminished-seventh', desc: 'Full Diminished 7th (o7/°7)', common: true, aliases: ['o7', '°7'] },
  { suffix: 'm7b5', label: '半减七', category: 'seventh', intervals: [0, 3, 6, 10], musicxmlKind: 'half-diminished', desc: 'Half-diminished 7th (ø7/min7)', common: true, aliases: ['min7', 'ø7', 'ø', 'm7(b5)'] },
  { suffix: 'dimmaj7', label: '减大七', category: 'seventh', intervals: [0, 3, 6, 11], musicxmlKind: 'diminished', desc: 'Diminished Major 7th', aliases: ['dimM7'] },
  { suffix: 'aug7', label: '增属七', category: 'seventh', intervals: [0, 4, 8, 10], musicxmlKind: 'augmented-seventh', desc: 'Augmented 7th (7#5)', common: true, aliases: ['7#5', '+7', '7+'] },
  { suffix: 'augmaj7', label: '增大七', category: 'seventh', intervals: [0, 4, 8, 11], musicxmlKind: 'major-seventh', desc: 'Augmented Major 7th (maj7#5)', aliases: ['maj7#5', 'M7#5', '+maj7', 'maj7+'] },
  { suffix: '7sus4', label: '属七挂四', category: 'seventh', intervals: [0, 5, 7, 10], musicxmlKind: 'dominant', desc: 'Dominant 7th sus4', common: true, aliases: ['7sus'] },
  { suffix: '7sus2', label: '属七挂二', category: 'seventh', intervals: [0, 2, 7, 10], musicxmlKind: 'dominant', desc: 'Dominant 7th sus2' },
  { suffix: '7b5', label: '属七降五', category: 'seventh', intervals: [0, 4, 6, 10], musicxmlKind: 'dominant', desc: 'Dominant 7th flat-5' },
  { suffix: 'maj7b5', label: '大七降五', category: 'seventh', intervals: [0, 4, 6, 11], musicxmlKind: 'major-seventh', desc: 'Major 7th flat-5', aliases: ['M7b5'] },

  // 5. Ninth / Eleventh / Thirteenth Extensions
  { suffix: '9', label: '属九', category: 'extended', intervals: [0, 4, 7, 10, 14], musicxmlKind: 'dominant-ninth', desc: 'Dominant 9th', common: true },
  { suffix: 'maj9', label: '大九', category: 'extended', intervals: [0, 4, 7, 11, 14], musicxmlKind: 'major-ninth', desc: 'Major 9th', common: true, aliases: ['M9', 'Δ9'] },
  { suffix: 'm9', label: '小九', category: 'extended', intervals: [0, 3, 7, 10, 14], musicxmlKind: 'minor-ninth', desc: 'Minor 9th', common: true },
  { suffix: 'mM9', label: '小大九', category: 'extended', intervals: [0, 3, 7, 11, 14], musicxmlKind: 'major-minor', desc: 'Minor-Major 9th', aliases: ['mmaj9'] },
  { suffix: '9sus4', label: '属九挂四', category: 'extended', intervals: [0, 5, 7, 10, 14], musicxmlKind: 'dominant-ninth', desc: 'Dominant 9th sus4', common: true, aliases: ['9sus'] },
  { suffix: '9#5', label: '增属九', category: 'extended', intervals: [0, 4, 8, 10, 14], musicxmlKind: 'dominant-ninth', desc: 'Dominant 9th #5', aliases: ['aug9'] },
  { suffix: '9b5', label: '属九降五', category: 'extended', intervals: [0, 4, 6, 10, 14], musicxmlKind: 'dominant-ninth', desc: 'Dominant 9th b5' },
  { suffix: '9#11', label: '属九升十一', category: 'extended', intervals: [0, 4, 7, 10, 14, 18], musicxmlKind: 'dominant-ninth', desc: 'Lydian Dominant 9#11' },
  { suffix: 'maj7#11', label: '大七升十一', category: 'extended', intervals: [0, 4, 7, 11, 18], musicxmlKind: 'major-seventh', desc: 'Lydian Major 7 #11', common: true, aliases: ['M7#11'] },
  { suffix: 'maj9#11', label: '大九升十一', category: 'extended', intervals: [0, 4, 7, 11, 14, 18], musicxmlKind: 'major-ninth', desc: 'Lydian Major 9 #11', aliases: ['M9#11'] },
  { suffix: '11', label: '属十一', category: 'extended', intervals: [0, 4, 7, 10, 14, 17], musicxmlKind: 'dominant-11th', desc: 'Dominant 11th', common: true },
  { suffix: 'maj11', label: '大十一', category: 'extended', intervals: [0, 4, 7, 11, 14, 17], musicxmlKind: 'major-11th', desc: 'Major 11th', aliases: ['M11'] },
  { suffix: 'm11', label: '小十一', category: 'extended', intervals: [0, 3, 7, 10, 14, 17], musicxmlKind: 'minor-11th', desc: 'Minor 11th', common: true },
  { suffix: 'm11b5', label: '半减十一', category: 'extended', intervals: [0, 3, 6, 10, 14, 17], musicxmlKind: 'minor-11th', desc: 'Half-diminished 11th' },
  { suffix: '7#11', label: '属七升十一', category: 'extended', intervals: [0, 4, 7, 10, 18], musicxmlKind: 'dominant', desc: 'Dominant 7 #11' },
  { suffix: '13', label: '属十三', category: 'extended', intervals: [0, 4, 7, 10, 14, 21], musicxmlKind: 'dominant-13th', desc: 'Dominant 13th', common: true },
  { suffix: 'maj13', label: '大十三', category: 'extended', intervals: [0, 4, 7, 11, 14, 21], musicxmlKind: 'major-13th', desc: 'Major 13th', aliases: ['M13'] },
  { suffix: 'm13', label: '小十三', category: 'extended', intervals: [0, 3, 7, 10, 14, 21], musicxmlKind: 'minor-13th', desc: 'Minor 13th' },
  { suffix: '13sus4', label: '属十三挂四', category: 'extended', intervals: [0, 5, 7, 10, 14, 21], musicxmlKind: 'dominant-13th', desc: 'Dominant 13th sus4', aliases: ['13sus'] },
  { suffix: '13#11', label: '属十三升十一', category: 'extended', intervals: [0, 4, 7, 10, 14, 18, 21], musicxmlKind: 'dominant-13th', desc: 'Dominant 13 #11' },
  { suffix: '7b13', label: '属七降十三', category: 'extended', intervals: [0, 4, 7, 10, 20], musicxmlKind: 'dominant', desc: 'Dominant 7 b13', aliases: ['7(b13)'] },

  // 6. Altered Dominants
  { suffix: '7b9', label: '属七降九', category: 'altered', intervals: [0, 4, 7, 10, 13], musicxmlKind: 'dominant', desc: 'Dominant 7 flat-9', common: true },
  { suffix: '7#9', label: '属七升九', category: 'altered', intervals: [0, 4, 7, 10, 15], musicxmlKind: 'dominant', desc: 'Dominant 7 sharp-9 (Hendrix)', common: true },
  { suffix: '7b9b5', label: '属七降九降五', category: 'altered', intervals: [0, 4, 6, 10, 13], musicxmlKind: 'dominant', desc: 'Dominant 7 b9 b5', aliases: ['7b5b9'] },
  { suffix: '7b9#5', label: '属七降九升五', category: 'altered', intervals: [0, 4, 8, 10, 13], musicxmlKind: 'dominant', desc: 'Dominant 7 b9 #5', aliases: ['7#5b9'] },
  { suffix: '7#9b5', label: '属七升九降五', category: 'altered', intervals: [0, 4, 6, 10, 15], musicxmlKind: 'dominant', desc: 'Dominant 7 #9 b5', aliases: ['7b5#9'] },
  { suffix: '7#9#5', label: '属七升九升五', category: 'altered', intervals: [0, 4, 8, 10, 15], musicxmlKind: 'dominant', desc: 'Dominant 7 #9 #5', aliases: ['7#5#9'] },
  { suffix: '7b9#11', label: '属七降九升十一', category: 'altered', intervals: [0, 4, 7, 10, 13, 18], musicxmlKind: 'dominant', desc: 'Dominant 7 b9 #11' },
  { suffix: '7b9b13', label: '属七降九降十三', category: 'altered', intervals: [0, 4, 7, 10, 13, 20], musicxmlKind: 'dominant', desc: 'Dominant 7 b9 b13' },
  { suffix: '7alt', label: '变化属七', category: 'altered', intervals: [0, 4, 6, 10, 13, 15], musicxmlKind: 'dominant', desc: 'Altered Dominant (b5/#5/b9/#9)', common: true, aliases: ['alt'] },
  { suffix: '11b9', label: '属十一降九', category: 'altered', intervals: [0, 4, 7, 10, 13, 17], musicxmlKind: 'dominant-11th', desc: 'Dominant 11 b9' },
  { suffix: '13b9', label: '属十三降九', category: 'altered', intervals: [0, 4, 7, 10, 13, 21], musicxmlKind: 'dominant-13th', desc: 'Dominant 13 b9' },
];

const QUALITY_MAP = new Map<string, ChordQualitySpec>();
for (const spec of CHORD_CATALOG) {
  QUALITY_MAP.set(spec.suffix, spec);
  if (spec.aliases) {
    for (const al of spec.aliases) {
      QUALITY_MAP.set(al, spec);
    }
  }
}

export function lookupChordQuality(q: string): ChordQualitySpec | null {
  if (q === '-64') return QUALITY_MAP.get('m') ?? null;
  return QUALITY_MAP.get(q) ?? null;
}

export const COMMON_GUITAR_VOICINGS: { name: string; frets: string }[] = [
  { name: 'C', frets: 'x32010' },
  { name: 'G', frets: '320003' },
  { name: 'D', frets: 'xx0232' },
  { name: 'A', frets: 'x02220' },
  { name: 'E', frets: '022100' },
  { name: 'F', frets: '133211' },
  { name: 'Am', frets: 'x02210' },
  { name: 'Em', frets: '022000' },
  { name: 'Dm', frets: 'xx0231' },
  { name: 'Bm', frets: 'x24432' },
  { name: 'F#m', frets: '244222' },
  { name: 'Bb', frets: 'x13331' },
  { name: 'G7', frets: '320001' },
  { name: 'Am7', frets: 'x02010' },
  { name: 'Cmaj7', frets: 'x32000' },
  { name: 'Cdim7', frets: 'x3424x' },
  { name: 'Bm7b5', frets: 'x2323x' },
  { name: 'Dsus4', frets: 'xx0233' },
];

export const CHORD_INVERSIONS = [
  { s: '_6', d: '第一转位（三音作低音）' },
  { s: '_46', d: '第二转位（五音作低音）' },
  { s: '_56', d: '七和弦一转（三音低音）' },
  { s: '_34', d: '七和弦二转（五音低音）' },
  { s: '_2', d: '七和弦三转（七音低音）' },
] as const;

export function parsePitchClassPrefix(s: string): { label: string; semi: number; len: number } | null {
  if (!s) return null;
  let i = 0;
  let preAlter = 0;
  if (s[i] === '#') { preAlter = 1; i++; }
  else if (s[i] === 'b') { preAlter = -1; i++; }
  const step = s[i];
  if (!step || !(step in STEP_SEMI)) return null;
  i++;
  let alter = preAlter;
  if (preAlter === 0 && (s[i] === '#' || s[i] === 'b')) {
    alter = s[i] === '#' ? 1 : -1;
    i++;
  }
  const semi = (STEP_SEMI[step] + alter + 12) % 12;
  const label = step + (alter > 0 ? '#' : alter < 0 ? 'b' : '');
  return { label, semi, len: i };
}

export interface ParsedChord {
  raw: string;
  root: string;
  rootSemi: number;
  quality: string;
  spec: ChordQualitySpec;
  inversion?: string;
  slashBass?: string;
  slashBassSemi?: number;
  midi: number[];
  toneNames: string[];
}

export function parseChordToken(
  token: string,
  preferFlat = false,
  baseOctaveMidi = 48
): ParsedChord | null {
  const raw = token.trim();
  if (!raw || raw === '-') return null;
  const rootParsed = parsePitchClassPrefix(raw);
  if (!rootParsed) return null;
  const rest = raw.slice(rootParsed.len);

  // Split quality from optional /Bass or _inversion (preserving 6/9 & m6/9 internal slash!)
  let qualEnd = 0;
  while (qualEnd < rest.length && rest[qualEnd] !== '_') {
    if (rest[qualEnd] === '/') {
      if (
        qualEnd > 0 &&
        rest[qualEnd - 1] === '6' &&
        rest[qualEnd + 1] === '9' &&
        (qualEnd + 2 === rest.length || rest[qualEnd + 2] === '/' || rest[qualEnd + 2] === '_')
      ) {
        qualEnd++;
        continue;
      }
      break;
    }
    qualEnd++;
  }
  const quality = rest.slice(0, qualEnd);
  const tail = rest.slice(qualEnd);

  let inversion: string | undefined;
  let slashBass: string | undefined;
  let slashBassSemi: number | undefined;

  if (tail.startsWith('/')) {
    const bp = parsePitchClassPrefix(tail.slice(1));
    if (!bp || bp.len !== tail.length - 1) return null;
    slashBass = bp.label;
    slashBassSemi = bp.semi;
  } else if (tail.startsWith('_')) {
    if (!/^_\d+$/.test(tail)) return null;
    inversion = tail;
  } else if (tail.length > 0) {
    return null;
  }

  const spec = lookupChordQuality(quality);
  if (!spec) return null;

  const names = preferFlat ? SEMI_FLAT : SEMI_SHARP;
  const rootMidi = baseOctaveMidi + rootParsed.semi;
  let midi = spec.intervals.map((iv) => rootMidi + iv);

  // Apply figured-bass inversion rotation
  const effInv = quality === '-64' ? '_46' : inversion;
  if (effInv && midi.length >= 3) {
    let rot = 0;
    if (effInv === '_6' || effInv === '_56') rot = 1;
    else if (effInv === '_46' || effInv === '_34' || effInv === '_4') rot = 2;
    else if (effInv === '_2' && midi.length >= 4) rot = 3;
    for (let k = 0; k < rot; k++) {
      midi = [...midi.slice(1), midi[0] + 12];
    }
  }

  // Apply /Bass slash bass strictly below upper chord tones
  if (slashBassSemi !== undefined) {
    let bassMidi = baseOctaveMidi - 12 + slashBassSemi;
    if (bassMidi < 36) bassMidi += 12;
    const upper = midi.map((m) => (m <= bassMidi ? m + 12 : m));
    midi = [bassMidi, ...upper.filter((m) => m !== bassMidi)];
  }

  const toneNames = Array.from(new Set(midi.map((m) => names[((m % 12) + 12) % 12])));
  return {
    raw,
    root: rootParsed.label,
    rootSemi: rootParsed.semi,
    quality,
    spec,
    inversion: effInv,
    slashBass,
    slashBassSemi,
    midi,
    toneNames,
  };
}

export function parseChordToMidi(token: string, baseOctaveMidi = 48): number[] {
  const parsed = parseChordToken(token, false, baseOctaveMidi);
  return parsed ? parsed.midi : [60, 64, 67];
}
