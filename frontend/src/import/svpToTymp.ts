/**
 * Pure TypeScript Synthesizer V Studio 1 & 2 (.svp) -> `.tymp` converter.
 * Isomorphic mirror of Go `internal/converter/svp2tymp.go`, enabling 0ms 100% offline
 * `.svp` inspection & import across Mobile APK, Offline PWA, Hybrid Mode, and Web.
 */

export const SV_QUARTER_BLICKS = 705_600_000;
export const SV_COL16_BLICKS = 176_400_000;
export const MAX_SVP_FILE_BYTES = 64 * 1024 * 1024;
const SVP_HEAD_WIDTH = 64;

export interface SvpImportOptions {
  /** 0-based indices into sorted vocal (non-instrumental) track list, in output order (0 -> LV, rest -> Harmony). */
  trackIndices?: number[];
  includeMutedTracks?: boolean;
  keyMode?: 'auto' | 'svp' | 'detect' | 'manual';
  manualKey?: string;
  preferFlat?: boolean;
  grid?: 16 | 8;
  detectTriplets?: boolean;
  skipBreathNotes?: boolean;
  preservePhonemes?: boolean;
  snapMicroGaps?: boolean;
  title?: string;
  targetPath?: string;
}

export interface SvpKeyEstimate {
  key: string;
  label: string;
  fifths: number;
  isMinor: boolean;
  confidence: number;
}

export interface SvpTrackSummary {
  index: number;
  rawTrackIndex: number;
  name: string;
  noteCount: number;
  rawNoteCount: number;
  breathCount: number;
  muted: boolean;
  language: string;
  voicebankName: string;
  lyricPreview: string;
  declaredScale: string;
  hasPhonemes: boolean;
  recommendedUse: boolean;
}

export interface SvpMeterSummary {
  barIndex: number;
  col: number;
  numerator: number;
  denominator: number;
}

export interface SvpTempoSummary {
  col: number;
  bpm: number;
}

export interface SvpInspectResult {
  fileName: string;
  title: string;
  version: number;
  totalBars: number;
  skippedAudioTracks: number;
  tracks: SvpTrackSummary[];
  meters: SvpMeterSummary[];
  tempos: SvpTempoSummary[];
  declaredKey?: SvpKeyEstimate;
  detectedKey: SvpKeyEstimate;
  recommendedKey: SvpKeyEstimate;
  warnings: string[];
}

export interface SvpConvertResult {
  tympText: string;
  log: string;
  keyUsed: string;
  trackCount: number;
  noteCount: number;
  tripletCount: number;
  autoSplitCount: number;
  skippedAudioTracks: number;
  skippedBreathNotes: number;
  skippedMutedNotes: number;
  droppedOverlaps: number;
  thinnedTempos: number;
  warnings: string[];
}

export const SVP_KEY_OPTIONS: ReadonlyArray<{ key: string; label: string; isMinor: boolean }> = [
  { key: 'C', label: 'C 大调 (C Major)', isMinor: false },
  { key: 'bD', label: 'bD 大调 (Db Major)', isMinor: false },
  { key: 'D', label: 'D 大调 (D Major)', isMinor: false },
  { key: 'bE', label: 'bE 大调 (Eb Major)', isMinor: false },
  { key: 'E', label: 'E 大调 (E Major)', isMinor: false },
  { key: 'F', label: 'F 大调 (F Major)', isMinor: false },
  { key: '#F', label: '#F 大调 (F# Major)', isMinor: false },
  { key: 'G', label: 'G 大调 (G Major)', isMinor: false },
  { key: 'bA', label: 'bA 大调 (Ab Major)', isMinor: false },
  { key: 'A', label: 'A 大调 (A Major)', isMinor: false },
  { key: 'bB', label: 'bB 大调 (Bb Major)', isMinor: false },
  { key: 'B', label: 'B 大调 (B Major)', isMinor: false },
  { key: 'Am', label: 'Am 小调 (A Minor)', isMinor: true },
  { key: 'bBm', label: 'bBm 小调 (Bb Minor)', isMinor: true },
  { key: 'Bm', label: 'Bm 小调 (B Minor)', isMinor: true },
  { key: 'Cm', label: 'Cm 小调 (C Minor)', isMinor: true },
  { key: '#Cm', label: '#Cm 小调 (C# Minor)', isMinor: true },
  { key: 'Dm', label: 'Dm 小调 (D Minor)', isMinor: true },
  { key: 'bEm', label: 'bEm 小调 (Eb Minor)', isMinor: true },
  { key: 'Em', label: 'Em 小调 (E Minor)', isMinor: true },
  { key: 'Fm', label: 'Fm 小调 (F Minor)', isMinor: true },
  { key: '#Fm', label: '#Fm 小调 (F# Minor)', isMinor: true },
  { key: 'Gm', label: 'Gm 小调 (G Minor)', isMinor: true },
  { key: '#Gm', label: '#Gm 小调 (G# Minor)', isMinor: true },
];

/* ── Raw JSON Types ─────────────────────────────────────────────────────────── */

interface RawSvpMeter {
  index?: number;
  numerator?: number;
  denominator?: number;
}

interface RawSvpTempo {
  position?: number;
  bpm?: number;
}

interface RawSvpScale {
  type?: string;
  root?: string;
}

interface RawSvpNote {
  onset?: number;
  duration?: number;
  pitch?: number;
  lyrics?: string;
  phonemes?: string;
  musicalType?: string;
  attributes?: { muted?: boolean };
}

interface RawSvpGroup {
  uuid?: string;
  name?: string;
  musicalScale?: RawSvpScale;
  notes?: RawSvpNote[];
}

interface RawSvpGroupRef {
  uuid?: string;
  groupID?: string;
  blickAbsoluteBegin?: number;
  blickAbsoluteEnd?: number;
  blickOffset?: number;
  pitchOffset?: number;
  mute?: boolean;
  isInstrumental?: boolean;
  audio?: { filename?: string };
  database?: { name?: string; language?: string; phoneset?: string };
}

interface RawSvpTrack {
  name?: string;
  dispOrder?: number;
  mixer?: { mute?: boolean; solo?: boolean; gainDecibel?: number; pan?: number };
  mainGroup?: RawSvpGroup;
  mainRef?: RawSvpGroupRef;
  groups?: RawSvpGroupRef[];
}

interface RawSvpProject {
  version?: number;
  time?: {
    meter?: RawSvpMeter[];
    tempo?: RawSvpTempo[];
  };
  library?: RawSvpGroup[];
  tracks?: RawSvpTrack[];
  renderConfig?: { filename?: string };
}

/* ── Internal Structures ────────────────────────────────────────────────────── */

interface FlatNote {
  onset: number;
  end: number;
  pitch: number;
  lyrics: string;
  phonemes: string;
  muted: boolean;
  isBreath: boolean;
  seq: number;
}

interface ParsedTrack {
  index: number;
  rawIndex: number;
  name: string;
  muted: boolean;
  language: string;
  voicebankName: string;
  declaredScale?: RawSvpScale;
  rawNotes: FlatNote[];
  hasPhonemes: boolean;
}

interface MeterSeg {
  barIndex: number;
  num: number;
  den: number;
  barCols: number;
  barBlicks: number;
  startCol: number;
  startBlick: number;
}

interface KeySpec {
  keyToken: string;
  label: string;
  rootIdx: number;
  rootStep: string;
  rootAlt: number;
  isMinor: boolean;
  fifths: number;
}

interface ParsedDoc {
  fileName: string;
  title: string;
  version: number;
  tracks: ParsedTrack[];
  skippedAudioTracks: number;
  meters: MeterSeg[];
  tempos: SvpTempoSummary[];
  warnings: string[];
  maxNoteBlick: number;
}

export function parsePartsOption(parts: string): number[] | undefined {
  const s = (parts || '').trim();
  if (!s) return undefined;
  const seen = new Set<number>();
  const out: number[] = [];
  for (const tok of s.split(',')) {
    const v = Number.parseInt(tok.trim(), 10);
    if (!Number.isFinite(v) || v < 1) continue;
    const idx = v - 1;
    if (!seen.has(idx)) {
      seen.add(idx);
      out.push(idx);
    }
  }
  return out.length > 0 ? out : undefined;
}

function baseFileName(p: string): string {
  const clean = (p || '').replace(/\\/g, '/');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function stripExt(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx > 0 ? name.slice(0, idx) : name;
}

function cleanSvpJsonText(buf: Uint8Array): string {
  if (buf.byteLength === 0) {
    throw new Error('SVP 文件为空（0 字节），已拒绝导入');
  }
  if (buf.byteLength > MAX_SVP_FILE_BYTES) {
    throw new Error('SVP 文件超过 64 MiB 上限，已拒绝导入');
  }
  let start = 0;
  if (buf.byteLength >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    start = 3;
  }
  let end = buf.byteLength;
  while (end > start && (buf[end - 1] === 0 || buf[end - 1] === 0x20 || buf[end - 1] === 0x09 || buf[end - 1] === 0x0d || buf[end - 1] === 0x0a)) {
    end--;
  }
  while (start < end && (buf[start] === 0 || buf[start] === 0x20 || buf[start] === 0x09 || buf[start] === 0x0d || buf[start] === 0x0a)) {
    start++;
  }
  if (start >= end || buf[start] !== 0x7b) {
    throw new Error('无效的 .svp 文件：内容不是有效的 Synthesizer V JSON 工程');
  }
  return new TextDecoder('utf-8').decode(buf.subarray(start, end));
}

function isBreathLyric(lyric: string): boolean {
  const s = lyric.trim().toLowerCase();
  return s === 'br' || s === 'sil' || s === 'sp' || s === 'ap' || s === 'pau';
}

function roundInt(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n);
}

function parseSvpDocument(buf: Uint8Array, fallbackName = 'imported.svp'): ParsedDoc {
  const jsonText = cleanSvpJsonText(buf);
  let raw: RawSvpProject;
  try {
    raw = JSON.parse(jsonText) as RawSvpProject;
  } catch (err) {
    throw new Error(`解析 .svp JSON 失败: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!raw || !Array.isArray(raw.tracks)) {
    throw new Error('无效的 .svp 工程：缺少 tracks 字段');
  }

  const fname = baseFileName(fallbackName || 'imported.svp');
  let title = String(raw.renderConfig?.filename ?? '').trim();
  if (!title || title.toLowerCase() === 'untitled') {
    title = stripExt(fname);
  }
  title = title.replace(/[\r\n]+/g, ' ').trim() || 'SVP 导入作品';

  const libMap = new Map<string, RawSvpGroup>();
  for (const g of raw.library ?? []) {
    if (g && typeof g.uuid === 'string' && g.uuid) {
      libMap.set(g.uuid, g);
    }
  }

  const ordered = raw.tracks
    .map((tr, origIdx) => ({
      origIdx,
      order: typeof tr?.dispOrder === 'number' && Number.isFinite(tr.dispOrder) ? tr.dispOrder : origIdx,
      tr,
    }))
    .sort((a, b) => (a.order !== b.order ? a.order - b.order : a.origIdx - b.origIdx));

  const collectGroupNotes = (
    notes: RawSvpNote[] | undefined,
    ref: RawSvpGroupRef | undefined,
    dst: FlatNote[],
    seqBox: { v: number }
  ) => {
    if (!Array.isArray(notes) || notes.length === 0) return;
    const bOff = roundInt(ref?.blickOffset ?? 0);
    const pOff = roundInt(ref?.pitchOffset ?? 0);
    const rawClipBegin = typeof ref?.blickAbsoluteBegin === 'number' ? ref.blickAbsoluteBegin : 0;
    const rawClipEnd = typeof ref?.blickAbsoluteEnd === 'number' ? ref.blickAbsoluteEnd : -1;
    const hasClip = Number.isFinite(rawClipEnd) && rawClipEnd >= 0 && rawClipEnd > rawClipBegin;
    const clipBegin = roundInt(rawClipBegin);
    const clipEnd = hasClip ? roundInt(rawClipEnd) : 0;

    for (const n of notes) {
      if (!n) continue;
      const dur = roundInt(n.duration ?? 0);
      if (dur <= 0) continue;
      let onset = roundInt(n.onset ?? 0) + bOff;
      let end = onset + dur;
      if (hasClip) {
        if (end <= clipBegin || onset >= clipEnd) continue;
        if (onset < clipBegin) onset = clipBegin;
        if (end > clipEnd) end = clipEnd;
      }
      if (end <= 0) continue;
      if (onset < 0) onset = 0;
      if (end <= onset) continue;
      let pitch = roundInt(n.pitch ?? 0) + pOff;
      if (pitch <= 0) continue;
      pitch = Math.max(12, Math.min(119, pitch));
      const lyr = String(n.lyrics ?? '').trim();
      seqBox.v++;
      dst.push({
        onset,
        end,
        pitch,
        lyrics: lyr,
        phonemes: String(n.phonemes ?? '').trim(),
        muted: Boolean(n.attributes?.muted),
        isBreath: isBreathLyric(lyr),
        seq: seqBox.v,
      });
    }
  };

  const tracks: ParsedTrack[] = [];
  let skippedAudioTracks = 0;
  let maxNoteBlick = 0;
  let vocalIdx = 0;

  for (const it of ordered) {
    const tr = it.tr;
    if (!tr) continue;
    const mainRef = tr.mainRef;
    const isAudio =
      Boolean(mainRef?.isInstrumental) || Boolean(mainRef?.audio?.filename && String(mainRef.audio.filename).trim());

    const flat: FlatNote[] = [];
    const seqBox = { v: 0 };
    let declScale: RawSvpScale | undefined =
      tr.mainGroup?.musicalScale?.root?.trim() ? tr.mainGroup.musicalScale : undefined;

    if (!mainRef?.isInstrumental) {
      collectGroupNotes(tr.mainGroup?.notes, mainRef, flat, seqBox);
    }
    for (const gref of tr.groups ?? []) {
      if (!gref || gref.isInstrumental || gref.mute) continue;
      const grp = gref.groupID ? libMap.get(gref.groupID) : undefined;
      if (!grp) continue;
      if (!declScale && grp.musicalScale?.root?.trim()) {
        declScale = grp.musicalScale;
      }
      collectGroupNotes(grp.notes, gref, flat, seqBox);
    }

    if (isAudio && flat.length === 0) {
      skippedAudioTracks++;
      continue;
    }
    if (flat.length === 0 && Array.isArray(tr.groups) && tr.groups.length > 0) {
      const allAudioRefs = tr.groups.every(
        (g) => Boolean(g?.isInstrumental) || Boolean(g?.audio?.filename && String(g.audio.filename).trim())
      );
      if (allAudioRefs) {
        skippedAudioTracks++;
        continue;
      }
    }

    let hasPh = false;
    for (const n of flat) {
      if (n.end > maxNoteBlick) maxNoteBlick = n.end;
      if (n.phonemes) hasPh = true;
    }

    const name = String(tr.name ?? '').trim() || `Track ${vocalIdx + 1}`;
    tracks.push({
      index: vocalIdx,
      rawIndex: it.origIdx,
      name,
      muted: Boolean(tr.mixer?.mute || mainRef?.mute),
      language: String(mainRef?.database?.language ?? '').trim(),
      voicebankName: String(mainRef?.database?.name ?? '').trim(),
      declaredScale: declScale,
      rawNotes: flat,
      hasPhonemes: hasPh,
    });
    vocalIdx++;
  }

  const warnings: string[] = [];
  const meters = buildMeterSegments(raw.time?.meter ?? [], warnings);
  const tempos = buildTempoList(raw.time?.tempo ?? []);

  return {
    fileName: fname,
    title,
    version: roundInt(raw.version ?? 0),
    tracks,
    skippedAudioTracks,
    meters,
    tempos,
    warnings,
    maxNoteBlick,
  };
}

function buildMeterSegments(rawMeters: RawSvpMeter[], warnings: string[]): MeterSeg[] {
  const cands: Array<{ index: number; num: number; den: number }> = [];
  for (const m of rawMeters) {
    if (!m) continue;
    const idx = Math.max(0, roundInt(m.index ?? 0));
    let num = roundInt(m.numerator ?? 4);
    let den = roundInt(m.denominator ?? 4);
    if (num <= 0) num = 4;
    if (num > 64) num = 64;
    if (![1, 2, 4, 8, 16, 32].includes(den)) {
      warnings.push(`小节 ${idx + 1} 拍号 ${m.numerator ?? 0}/${m.denominator ?? 0} 分母非常规，已回退为 4/4`);
      num = 4;
      den = 4;
    }
    if ((16 * num) % den !== 0) {
      warnings.push(`小节 ${idx + 1} 拍号 ${num}/${den} 非 1/16 网格整数列，已折算为 ${num}/16`);
      den = 16;
    }
    cands.push({ index: idx, num, den });
  }
  cands.sort((a, b) => a.index - b.index);
  const dedup: Array<{ index: number; num: number; den: number }> = [];
  for (const m of cands) {
    if (dedup.length > 0 && dedup[dedup.length - 1].index === m.index) {
      dedup[dedup.length - 1] = m;
    } else {
      dedup.push(m);
    }
  }
  if (dedup.length === 0 || dedup[0].index > 0) {
    dedup.unshift({ index: 0, num: 4, den: 4 });
  }

  const segs: MeterSeg[] = [];
  let curCol = 0;
  let curBlick = 0;
  for (let i = 0; i < dedup.length; i++) {
    const m = dedup[i];
    if (i > 0) {
      const prev = segs[segs.length - 1];
      const bars = Math.max(0, m.index - prev.barIndex);
      curCol += bars * prev.barCols;
      curBlick += bars * prev.barBlicks;
    }
    if (segs.length > 0 && segs[segs.length - 1].num === m.num && segs[segs.length - 1].den === m.den) {
      continue;
    }
    const barCols = Math.max(1, Math.trunc((16 * m.num) / m.den));
    segs.push({
      barIndex: m.index,
      num: m.num,
      den: m.den,
      barCols,
      barBlicks: barCols * SV_COL16_BLICKS,
      startCol: curCol,
      startBlick: curBlick,
    });
  }
  return segs;
}

function buildTempoList(rawTempos: RawSvpTempo[]): SvpTempoSummary[] {
  const list: Array<{ pos: number; bpm: number; seq: number }> = [];
  rawTempos.forEach((t, seq) => {
    if (!t || typeof t.bpm !== 'number' || !Number.isFinite(t.bpm) || t.bpm <= 0) return;
    const bpm = Math.max(20, Math.min(400, t.bpm));
    const pos = Math.max(0, roundInt(t.position ?? 0));
    list.push({ pos, bpm, seq });
  });
  if (list.length === 0) return [{ col: 0, bpm: 120 }];
  list.sort((a, b) => (a.pos !== b.pos ? a.pos - b.pos : a.seq - b.seq));

  const out: SvpTempoSummary[] = [];
  for (const ev of list) {
    const col = Math.max(0, Math.round(ev.pos / SV_COL16_BLICKS));
    if (out.length > 0 && out[out.length - 1].col === col) {
      out[out.length - 1].bpm = ev.bpm;
    } else {
      out.push({ col, bpm: ev.bpm });
    }
  }
  if (out.length === 0) return [{ col: 0, bpm: 120 }];
  if (out[0].col > 0) {
    out.unshift({ col: 0, bpm: out[0].bpm });
  }
  return out;
}

/* ── Key Signature & Krumhansl-Schmuckler Detection ─────────────────────────── */

const STEP_NAMES = ['C', 'D', 'E', 'F', 'G', 'A', 'B'] as const;
const STEP_SEMIS = [0, 2, 4, 5, 7, 9, 11] as const;
const MAJOR_SEMIS = [0, 2, 4, 5, 7, 9, 11] as const;
const MINOR_SEMIS = [0, 2, 3, 5, 7, 8, 10] as const;
const KS_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88] as const;
const KS_MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17] as const;

const CANON_MAJ = [
  { token: 'C', label: 'C 大调 (C Major)', root: 'C', alt: 0, fifths: 0 },
  { token: 'bD', label: 'bD 大调 (Db Major)', root: 'D', alt: -1, fifths: -5 },
  { token: 'D', label: 'D 大调 (D Major)', root: 'D', alt: 0, fifths: 2 },
  { token: 'bE', label: 'bE 大调 (Eb Major)', root: 'E', alt: -1, fifths: -3 },
  { token: 'E', label: 'E 大调 (E Major)', root: 'E', alt: 0, fifths: 4 },
  { token: 'F', label: 'F 大调 (F Major)', root: 'F', alt: 0, fifths: -1 },
  { token: '#F', label: '#F 大调 (F# Major)', root: 'F', alt: 1, fifths: 6 },
  { token: 'G', label: 'G 大调 (G Major)', root: 'G', alt: 0, fifths: 1 },
  { token: 'bA', label: 'bA 大调 (Ab Major)', root: 'A', alt: -1, fifths: -4 },
  { token: 'A', label: 'A 大调 (A Major)', root: 'A', alt: 0, fifths: 3 },
  { token: 'bB', label: 'bB 大调 (Bb Major)', root: 'B', alt: -1, fifths: -2 },
  { token: 'B', label: 'B 大调 (B Major)', root: 'B', alt: 0, fifths: 5 },
] as const;

const CANON_MIN = [
  { token: 'Cm', label: 'Cm 小调 (C Minor)', root: 'C', alt: 0, fifths: -3 },
  { token: '#Cm', label: '#Cm 小调 (C# Minor)', root: 'C', alt: 1, fifths: 4 },
  { token: 'Dm', label: 'Dm 小调 (D Minor)', root: 'D', alt: 0, fifths: -1 },
  { token: 'bEm', label: 'bEm 小调 (Eb Minor)', root: 'E', alt: -1, fifths: -6 },
  { token: 'Em', label: 'Em 小调 (E Minor)', root: 'E', alt: 0, fifths: 1 },
  { token: 'Fm', label: 'Fm 小调 (F Minor)', root: 'F', alt: 0, fifths: -4 },
  { token: '#Fm', label: '#Fm 小调 (F# Minor)', root: 'F', alt: 1, fifths: 3 },
  { token: 'Gm', label: 'Gm 小调 (G Minor)', root: 'G', alt: 0, fifths: -2 },
  { token: '#Gm', label: '#Gm 小调 (G# Minor)', root: 'G', alt: 1, fifths: 5 },
  { token: 'Am', label: 'Am 小调 (A Minor)', root: 'A', alt: 0, fifths: 0 },
  { token: 'bBm', label: 'bBm 小调 (Bb Minor)', root: 'B', alt: -1, fifths: -5 },
  { token: 'Bm', label: 'Bm 小调 (B Minor)', root: 'B', alt: 0, fifths: 2 },
] as const;

function stepIdx(ch: string): number {
  const idx = STEP_NAMES.indexOf(ch.toUpperCase() as (typeof STEP_NAMES)[number]);
  return idx >= 0 ? idx : 0;
}

function keyFromPC(pc: number, isMinor: boolean): KeySpec {
  const p = ((pc % 12) + 12) % 12;
  const c = isMinor ? CANON_MIN[p] : CANON_MAJ[p];
  return {
    keyToken: c.token,
    label: c.label,
    rootIdx: stepIdx(c.root),
    rootStep: c.root,
    rootAlt: c.alt,
    isMinor,
    fifths: c.fifths,
  };
}

function parseKeyString(raw: string, forceMinor?: boolean): KeySpec | null {
  let s = (raw || '')
    .trim()
    .replace(/^\|/, '')
    .replace(/^1=/, '')
    .replace(/^=/, '')
    .replace(/~$/, '')
    .replace(/♯/g, '#')
    .replace(/♭/g, 'b')
    .trim();
  if (!s) return null;
  let isMinor = false;
  if (/minor$/i.test(s)) {
    isMinor = true;
    s = s.slice(0, -5).trim();
  } else if (/major$/i.test(s)) {
    isMinor = false;
    s = s.slice(0, -5).trim();
  } else if (s.endsWith('m')) {
    isMinor = true;
    s = s.slice(0, -1);
  } else if (s.endsWith('M')) {
    isMinor = false;
    s = s.slice(0, -1);
  }
  if (forceMinor !== undefined) isMinor = forceMinor;

  let alt = 0;
  if (s.length >= 2 && ['#', '+', 'b', '-'].includes(s[0])) {
    alt = s[0] === '#' || s[0] === '+' ? 1 : -1;
    s = s.slice(1);
  }
  if (!s) return null;
  const root = s[0].toUpperCase();
  if (root < 'A' || root > 'G') return null;
  if (s.length >= 2 && alt === 0) {
    if (s[1] === '#' || s[1] === '+') alt = 1;
    else if (s[1] === 'b' || s[1] === '-') alt = -1;
  }
  const pc = (STEP_SEMIS[stepIdx(root)] + alt + 12) % 12;
  return keyFromPC(pc, isMinor);
}

function parseScale(sc?: RawSvpScale): KeySpec | null {
  if (!sc || !sc.root?.trim()) return null;
  const isMin = String(sc.type ?? '').toLowerCase().includes('minor');
  return parseKeyString(sc.root, isMin);
}

function detectKeyKrumhansl(tracks: ParsedTrack[]): SvpKeyEstimate {
  const chroma = new Array<number>(12).fill(0);
  let total = 0;
  for (const tr of tracks) {
    for (const n of tr.rawNotes) {
      if (n.muted || n.isBreath || n.end <= n.onset) continue;
      const w = (n.end - n.onset) / SV_QUARTER_BLICKS;
      if (w <= 0) continue;
      chroma[((n.pitch % 12) + 12) % 12] += w;
      total += w;
    }
  }
  if (total <= 1e-6) {
    const k = keyFromPC(0, false);
    return { key: k.keyToken, label: k.label, fifths: k.fifths, isMinor: false, confidence: 0 };
  }
  const meanC = chroma.reduce((a, b) => a + b, 0) / 12;
  const pearson = (prof: readonly number[], shift: number): number => {
    const meanP = prof.reduce((a, b) => a + b, 0) / 12;
    let num = 0;
    let denC = 0;
    let denP = 0;
    for (let i = 0; i < 12; i++) {
      const dc = chroma[(i + shift) % 12] - meanC;
      const dp = prof[i] - meanP;
      num += dc * dp;
      denC += dc * dc;
      denP += dp * dp;
    }
    if (denC <= 1e-12 || denP <= 1e-12) return -1;
    return num / Math.sqrt(denC * denP);
  };

  let bestR = -2;
  let secondR = -2;
  let bestPC = 0;
  let bestMinor = false;
  for (let pc = 0; pc < 12; pc++) {
    for (const isMin of [false, true]) {
      const r = pearson(isMin ? KS_MINOR : KS_MAJOR, pc);
      if (r > bestR) {
        secondR = bestR;
        bestR = r;
        bestPC = pc;
        bestMinor = isMin;
      } else if (r > secondR) {
        secondR = r;
      }
    }
  }
  const gap = Math.max(0, bestR - secondR);
  const conf = Math.round(Math.max(0, Math.min(0.99, ((bestR + 1) / 2) * 0.65 + Math.min(0.35, gap * 3))) * 100) / 100;
  const k = keyFromPC(bestPC, bestMinor);
  return { key: k.keyToken, label: k.label, fifths: k.fifths, isMinor: k.isMinor, confidence: conf };
}

function resolveKey(
  doc: ParsedDoc,
  selected: ParsedTrack[],
  opts: SvpImportOptions
): { key: KeySpec; detected: SvpKeyEstimate; declared?: SvpKeyEstimate } {
  let declSpec: KeySpec | null = null;
  for (const tr of selected) {
    const ks = parseScale(tr.declaredScale);
    if (ks) {
      declSpec = ks;
      break;
    }
  }
  if (!declSpec) {
    for (const tr of doc.tracks) {
      const ks = parseScale(tr.declaredScale);
      if (ks) {
        declSpec = ks;
        break;
      }
    }
  }
  const declared: SvpKeyEstimate | undefined = declSpec
    ? { key: declSpec.keyToken, label: declSpec.label, fifths: declSpec.fifths, isMinor: declSpec.isMinor, confidence: 1 }
    : undefined;

  const detected = detectKeyKrumhansl(selected.length > 0 ? selected : doc.tracks);
  const mode = (opts.keyMode || 'auto').toLowerCase();

  if (mode === 'manual' && opts.manualKey) {
    const ks = parseKeyString(opts.manualKey);
    if (ks) return { key: ks, detected, declared };
  } else if (mode === 'svp') {
    return { key: declSpec ?? keyFromPC(0, false), detected, declared };
  } else if (mode === 'detect') {
    const ks = parseKeyString(detected.key);
    if (ks) return { key: ks, detected, declared };
  } else {
    if (declSpec) {
      return { key: declSpec, detected, declared };
    }
    if (detected.confidence >= 0.5) {
      const ks = parseKeyString(detected.key);
      if (ks) return { key: ks, detected, declared };
    }
  }
  return { key: keyFromPC(0, false), detected, declared };
}

/* ── §11 Progressive Octave Inverse (exact C99 mirror for Major & Minor) ──── */

const OCT_DEG_TABLE: ReadonlyArray<readonly [number, number, number]> = [
  [0, 0, 0],
  [0, -8, 8],
  [2, -7, 9],
  [3, -6, 3],
  [4, -5, 4],
  [5, -4, 5],
  [-3, -3, 6],
  [-2, -9, 7],
];

function octDegVal(n: number, prevSolm: number, sym: 0 | 1 | 2): number {
  if (n === 4 && prevSolm >= 6) return sym === 1 ? -5 : sym === 2 ? 4 : -5;
  if (n === 5 && !(prevSolm >= 2 && prevSolm <= 4)) return sym === 1 ? -4 : sym === 2 ? 5 : -4;
  return OCT_DEG_TABLE[n][sym];
}

function midiToPitchInKey(
  midi: number,
  ks: KeySpec,
  preferFlat: boolean
): { degree: number; acc: '+' | '-' | ''; step: string; alter: number; octave: number } {
  const m = Math.max(12, Math.min(119, Math.round(midi)));
  const tonicPC = (STEP_SEMIS[ks.rootIdx] + ks.rootAlt + 12) % 12;
  const pc = ((m - tonicPC) % 12 + 12) % 12;

  let degree = 1;
  let acc: '+' | '-' | '' = '';
  if (ks.isMinor) {
    switch (pc) {
      case 0: degree = 1; break;
      case 1: degree = preferFlat ? 2 : 1; acc = preferFlat ? '-' : '+'; break;
      case 2: degree = 2; break;
      case 3: degree = 3; break;
      case 4: degree = 3; acc = '+'; break;
      case 5: degree = 4; break;
      case 6: degree = preferFlat ? 5 : 4; acc = preferFlat ? '-' : '+'; break;
      case 7: degree = 5; break;
      case 8: degree = 6; break;
      case 9: degree = 6; acc = '+'; break;
      case 10: degree = 7; break;
      case 11: degree = 7; acc = '+'; break;
    }
  } else {
    switch (pc) {
      case 0: degree = 1; break;
      case 1: degree = preferFlat ? 2 : 1; acc = preferFlat ? '-' : '+'; break;
      case 2: degree = 2; break;
      case 3: degree = preferFlat ? 3 : 2; acc = preferFlat ? '-' : '+'; break;
      case 4: degree = 3; break;
      case 5: degree = 4; break;
      case 6: degree = preferFlat ? 5 : 4; acc = preferFlat ? '-' : '+'; break;
      case 7: degree = 5; break;
      case 8: degree = preferFlat ? 6 : 5; acc = preferFlat ? '-' : '+'; break;
      case 9: degree = 6; break;
      case 10: degree = preferFlat ? 7 : 6; acc = preferFlat ? '-' : '+'; break;
      case 11: degree = 7; break;
    }
  }

  const sIdx = (ks.rootIdx + degree - 1) % 7;
  const step = STEP_NAMES[sIdx];
  const scaleSemi = ks.isMinor ? MINOR_SEMIS[degree - 1] : MAJOR_SEMIS[degree - 1];
  const accVal = acc === '+' ? 1 : acc === '-' ? -1 : 0;
  const target = STEP_SEMIS[ks.rootIdx] + scaleSemi + ks.rootAlt + accVal;
  let alter = target - STEP_SEMIS[sIdx];
  while (alter > 6) alter -= 12;
  while (alter < -6) alter += 12;
  const octave = Math.max(0, Math.min(9, Math.round((m - STEP_SEMIS[sIdx] - alter) / 12) - 1));
  return { degree, acc, step, alter, octave };
}

function solveOctaveSyms(
  deg: number,
  targetOct: number,
  ks: KeySpec,
  anchor: { step: string; octave: number } | null
): Array<"'" | '.'> {
  if (!anchor) return [];
  const prevIdx = stepIdx(anchor.step);
  const prevSolm = ((prevIdx - ks.rootIdx + 7) % 7) + 1;
  const prevSci = 7 * anchor.octave + prevIdx;
  const d = ((deg - 1) % 7 + 7) % 7 + 1;
  const n = ((d - prevSolm + 7) % 7) + 1;

  const baseOct = (sym: 0 | 1 | 2): number => {
    const val = octDegVal(n, prevSolm, sym);
    const steps = val > 0 ? val - 1 : val < 0 ? val + 1 : 0;
    const pos = prevSci + steps;
    return pos >= 0 ? Math.floor(pos / 7) : -Math.floor((-pos + 6) / 7);
  };

  const oct0 = baseOct(0);
  if (targetOct === oct0) return [];
  const oct2 = baseOct(2);
  const oct1 = baseOct(1);

  let best: Array<"'" | '.'> = [];
  if (targetOct >= oct2) {
    best = new Array(Math.min(4, 1 + (targetOct - oct2))).fill("'");
  }
  if (targetOct <= oct1) {
    const cand: Array<"'" | '.'> = new Array(Math.min(4, 1 + (oct1 - targetOct))).fill('.');
    if (best.length === 0 || cand.length < best.length) best = cand;
  }
  if (best.length === 0) {
    const diff = targetOct - oct0;
    if (diff > 0) return new Array(Math.min(4, diff)).fill("'");
    if (diff < 0) return new Array(Math.min(4, -diff)).fill('.');
  }
  return best;
}

/* ── Meter / Bar Helpers ────────────────────────────────────────────────────── */

function meterSegAtCol(segs: MeterSeg[], col: number): number {
  let idx = 0;
  for (let i = 1; i < segs.length; i++) {
    if (segs[i].startCol <= col) idx = i;
    else break;
  }
  return idx;
}

function twoMeasureColsAtCol(segs: MeterSeg[], col: number): number {
  const si = meterSegAtCol(segs, col);
  const bc = segs[si].barCols > 0 ? segs[si].barCols : 16;
  const nextBarCol = segs[si].startCol + (Math.floor((col - segs[si].startCol) / bc) + 1) * bc;
  const si2 = meterSegAtCol(segs, nextBarCol);
  const bc2 = segs[si2].barCols > 0 ? segs[si2].barCols : bc;
  return bc + bc2;
}

function computeTotalCols(segs: MeterSeg[], maxBlick: number): number {
  const lastCol = Math.max(16, Math.ceil(maxBlick / SV_COL16_BLICKS));
  const si = meterSegAtCol(segs, lastCol);
  const seg = segs[si];
  const rel = Math.max(seg.barCols, lastCol - seg.startCol);
  const bars = Math.ceil(rel / seg.barCols);
  return seg.startCol + bars * seg.barCols;
}

function countBarsUpToCol(segs: MeterSeg[], totalCols: number): number {
  let bars = 0;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    const endCol = i + 1 < segs.length ? Math.min(totalCols, segs[i + 1].startCol) : totalCols;
    if (endCol > s.startCol) {
      bars += Math.ceil((endCol - s.startCol) / s.barCols);
    }
  }
  return Math.max(1, bars);
}

/* ── Inspection API ─────────────────────────────────────────────────────────── */

function isAsciiHead(s: string): boolean {
  return s.length > 0 && (s.codePointAt(0) ?? 0) < 0x80;
}

function joinPreviewLyrics(parts: string[]): string {
  let out = '';
  for (let i = 0; i < parts.length; i++) {
    if (i > 0 && (isAsciiHead(parts[i - 1]) || isAsciiHead(parts[i]))) {
      out += ' ';
    }
    out += parts[i];
  }
  return out;
}

export function inspectSvpBytes(buf: Uint8Array, fileName = 'imported.svp'): SvpInspectResult {
  const doc = parseSvpDocument(buf, fileName);
  if (doc.tracks.length === 0) {
    throw new Error(`该 .svp 工程不包含任何可导入的人声/音符轨道（已跳过 ${doc.skippedAudioTracks} 条伴奏音频轨）`);
  }

  const anyUnmutedWithNotes = doc.tracks.some(
    (tr) => !tr.muted && tr.rawNotes.some((n) => !n.muted && !n.isBreath)
  );

  const summaries: SvpTrackSummary[] = [];
  const activeTracks: ParsedTrack[] = [];

  for (const tr of doc.tracks) {
    let noteCount = 0;
    let breathCount = 0;
    const previewParts: string[] = [];
    const sorted = [...tr.rawNotes].sort((a, b) => (a.onset !== b.onset ? a.onset - b.onset : a.seq - b.seq));
    for (const n of sorted) {
      if (n.muted) continue;
      if (n.isBreath) {
        breathCount++;
        continue;
      }
      noteCount++;
      if (previewParts.length < 20 && n.lyrics && n.lyrics !== '-' && n.lyrics !== '+') {
        previewParts.push(n.lyrics);
      }
    }
    const declSpec = parseScale(tr.declaredScale);
    const recommendedUse = noteCount > 0 && (!tr.muted || !anyUnmutedWithNotes);
    if (recommendedUse) activeTracks.push(tr);

    summaries.push({
      index: tr.index,
      rawTrackIndex: tr.rawIndex,
      name: tr.name,
      noteCount,
      rawNoteCount: tr.rawNotes.length,
      breathCount,
      muted: tr.muted,
      language: tr.language,
      voicebankName: tr.voicebankName,
      lyricPreview: joinPreviewLyrics(previewParts),
      declaredScale: declSpec?.keyToken ?? '',
      hasPhonemes: tr.hasPhonemes,
      recommendedUse,
    });
  }

  const { key: recKeySpec, detected, declared } = resolveKey(doc, activeTracks, { keyMode: 'auto' });
  const recommendedKey: SvpKeyEstimate = {
    key: recKeySpec.keyToken,
    label: recKeySpec.label,
    fifths: recKeySpec.fifths,
    isMinor: recKeySpec.isMinor,
    confidence: declared && recKeySpec.keyToken === declared.key ? declared.confidence : detected.confidence,
  };

  const totalCols = computeTotalCols(doc.meters, doc.maxNoteBlick);
  return {
    fileName: doc.fileName,
    title: doc.title,
    version: doc.version,
    totalBars: countBarsUpToCol(doc.meters, totalCols),
    skippedAudioTracks: doc.skippedAudioTracks,
    tracks: summaries,
    meters: doc.meters.map((m) => ({
      barIndex: m.barIndex,
      col: m.startCol,
      numerator: m.num,
      denominator: m.den,
    })),
    tempos: doc.tempos,
    declaredKey: declared,
    detectedKey: detected,
    recommendedKey,
    warnings: [...doc.warnings],
  };
}

/* ── Track Quantization, Triplets & .tymp Serialization ─────────────────────── */

interface TripletBlock {
  startCol: number;
  spanCols: number;
  isDouble: boolean;
  slots: [FlatNote | null, FlatNote | null, FlatNote | null];
  slotHolds: [boolean, boolean, boolean];
  endBlick: number;
}

interface QuantEvent {
  col: number;
  endCol: number;
  midi: number;
  lyric: string;
  phonemes: string;
  isAutoSplit: boolean;
}

interface EncodedTrack {
  name: string;
  octaveBase: number;
  aboveRows: string[];
  musicRow: string;
  belowRow: string;
  lyricRow: string;
  noteCount: number;
  tripletCount: number;
  autoSplitCount: number;
  skippedBreath: number;
  skippedMuted: number;
  droppedOverlap: number;
}

function cleanTrackNotes(raw: FlatNote[], skipBreath: boolean) {
  let skippedBreath = 0;
  let skippedMuted = 0;
  let droppedOverlap = 0;
  const cands: FlatNote[] = [];
  for (const n of raw) {
    if (n.muted) {
      skippedMuted++;
      continue;
    }
    if (skipBreath && n.isBreath) {
      skippedBreath++;
      continue;
    }
    cands.push({ ...n });
  }
  cands.sort((a, b) =>
    a.onset !== b.onset ? a.onset - b.onset : a.pitch !== b.pitch ? b.pitch - a.pitch : a.seq - b.seq
  );

  const sameOnsetTol = SV_COL16_BLICKS / 8;
  const cleaned: FlatNote[] = [];
  for (const n of cands) {
    if (cleaned.length > 0) {
      const prev = cleaned[cleaned.length - 1];
      if (n.onset - prev.onset < sameOnsetTol) {
        droppedOverlap++;
        if (n.pitch === prev.pitch && n.end > prev.end) prev.end = n.end;
        continue;
      }
      if (prev.end > n.onset) prev.end = n.onset;
    }
    cleaned.push(n);
  }
  return { cleaned, skippedBreath, skippedMuted, droppedOverlap };
}

function detectTriplets(
  notes: FlatNote[],
  segs: MeterSeg[],
  totalCols: number
): { blocks: Map<number, TripletBlock>; consumed: boolean[] } {
  const blocks = new Map<number, TripletBlock>();
  const consumed = new Array<boolean>(notes.length).fill(false);
  if (notes.length === 0) return { blocks, consumed };

  const tol = SV_COL16_BLICKS * 0.16;
  const tryWindow = (winCol: number, spanCols: number, isDouble: boolean): boolean => {
    const winBlick = winCol * SV_COL16_BLICKS;
    const winDur = spanCols * SV_COL16_BLICKS;
    const winEnd = winBlick + winDur;

    const idxs: number[] = [];
    for (let i = 0; i < notes.length; i++) {
      if (consumed[i]) continue;
      if (notes[i].onset >= winBlick - tol && notes[i].onset < winEnd - tol) {
        idxs.push(i);
      }
    }
    if (idxs.length === 0 || idxs.length > 3) return false;

    const slotDur = winDur / 3;
    const slotNotes: [FlatNote | null, FlatNote | null, FlatNote | null] = [null, null, null];
    const slotIdxs = [0, 0, 0];
    let offGrid = false;

    for (const idx of idxs) {
      const rel = notes[idx].onset - winBlick;
      const relCol = rel / SV_COL16_BLICKS;
      if (Math.abs(relCol - Math.round(relCol)) > 0.18) offGrid = true;
      const si = Math.round(rel / slotDur);
      if (si < 0 || si > 2) return false;
      if (Math.abs(rel - si * slotDur) > tol) return false;
      if (slotNotes[si] !== null) return false;
      slotNotes[si] = { ...notes[idx] };
      slotIdxs[si] = idx + 1;
    }
    if (!offGrid) return false;
    if (isDouble && slotNotes[2] === null) return false;

    let prevEnd = 0;
    for (const n of notes) {
      if (n.onset < winBlick - tol && n.end > prevEnd) prevEnd = n.end;
    }
    const holds: [boolean, boolean, boolean] = [false, false, false];
    let activeEnd = prevEnd;
    for (let k = 0; k < 3; k++) {
      if (slotNotes[k]) {
        activeEnd = slotNotes[k]!.end;
      } else {
        const slotMid = winBlick + (k + 0.5) * slotDur;
        if (activeEnd > slotMid) holds[k] = true;
      }
    }
    for (let k = 0; k < 3; k++) {
      if (slotIdxs[k] > 0) consumed[slotIdxs[k] - 1] = true;
    }
    blocks.set(winCol, {
      startCol: winCol,
      spanCols,
      isDouble,
      slots: slotNotes,
      slotHolds: holds,
      endBlick: activeEnd,
    });
    return true;
  };

  for (let si = 0; si < segs.length; si++) {
    const seg = segs[si];
    const segEnd = si + 1 < segs.length ? Math.min(totalCols, segs[si + 1].startCol) : totalCols;
    for (let barStart = seg.startCol; barStart < segEnd; barStart += seg.barCols) {
      const barEnd = Math.min(segEnd, barStart + seg.barCols);
      for (let col = barStart; col < barEnd; ) {
        if (col + 8 <= barEnd && tryWindow(col, 8, true)) {
          col += 8;
          continue;
        }
        if (col + 4 <= barEnd && tryWindow(col, 4, false)) {
          col += 4;
          continue;
        }
        col += 4;
      }
    }
  }
  return { blocks, consumed };
}

function sanitizePhonemes(ph: string): string {
  const cleaned = ph
    .trim()
    .replace(/[\[\]"\r\n\t]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const enc = new TextEncoder();
  if (enc.encode(cleaned).byteLength <= 58) return cleaned;
  let out = cleaned;
  while (out.length > 0 && enc.encode(out).byteLength > 58) {
    out = out.slice(0, -1);
  }
  return out.trim();
}

function formatLyricToken(rawLyric: string, rawPhonemes: string, preservePhonemes: boolean): string {
  let s = rawLyric.replace(/[\r\n\t\[\]]/g, '').trim();
  if (!s || s === '-' || s === '+' || s === '－') return '-';
  if (/\s/.test(s)) {
    s = s.replace(/\s+/g, '');
    if (!s) return '-';
  }
  if (preservePhonemes) {
    const ph = sanitizePhonemes(rawPhonemes);
    if (ph) return `${s}[p:${ph}]`;
  }
  return s;
}

function looksLikeChordLineSimple(tokens: string[]): boolean {
  if (tokens.length === 0) return false;
  for (const t of tokens) {
    if (t === '-') continue;
    if (!t || t[0] < 'A' || t[0] > 'G') return false;
  }
  return true;
}

function serializeLyricLine(tokens: string[], gaps: number[]): string {
  if (tokens.length === 0) return '';
  let out = '';
  let hasNonASCII = false;
  let hasMultiLetterASCII = false;
  let allDashes = true;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok !== '-') allDashes = false;
    const bi = tok.indexOf('[');
    const baseTok = bi > 0 ? tok.slice(0, bi) : tok;
    let alphaCnt = 0;
    for (const ch of baseTok) {
      const cp = ch.codePointAt(0) ?? 0;
      if (cp >= 0x80) hasNonASCII = true;
      else if ((cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122)) alphaCnt++;
    }
    if (alphaCnt >= 2) hasMultiLetterASCII = true;

    if (i > 0) {
      const prev = tokens[i - 1];
      if (gaps[i] >= 2 || tok === '-' || prev === '-' || isAsciiHead(tok) || isAsciiHead(prev)) {
        out += ' ';
      }
    }
    out += tok;
  }

  const first = tokens[0];
  let needsWrap = false;
  if (first && first[0] >= '0' && first[0] <= '9') needsWrap = true;
  if (/[|<>&"]/.test(out)) needsWrap = true;
  if (!hasNonASCII && !hasMultiLetterASCII && !allDashes) needsWrap = true;
  if (!hasNonASCII && looksLikeChordLineSimple(tokens)) needsWrap = true;

  if (needsWrap) {
    return `*l|"${out.replace(/"/g, "'")}"`;
  }
  return out;
}

function encodeTrack(
  tr: ParsedTrack,
  segs: MeterSeg[],
  totalCols: number,
  ks: KeySpec,
  preferFlat: boolean,
  opts: SvpImportOptions
): EncodedTrack {
  const gridStep = opts.grid === 8 ? 2 : 1;
  const detectTrip = (opts.detectTriplets ?? true) && gridStep === 1;
  const skipBreath = opts.skipBreathNotes ?? true;
  const preservePh = opts.preservePhonemes ?? true;
  const snapGaps = opts.snapMicroGaps ?? true;

  const { cleaned: notes, skippedBreath, skippedMuted, droppedOverlap } = cleanTrackNotes(tr.rawNotes, skipBreath);
  const res: EncodedTrack = {
    name: tr.name,
    octaveBase: 4,
    aboveRows: [''],
    musicRow: '',
    belowRow: '',
    lyricRow: '',
    noteCount: 0,
    tripletCount: 0,
    autoSplitCount: 0,
    skippedBreath,
    skippedMuted,
    droppedOverlap,
  };
  if (notes.length === 0) return res;

  const { blocks: tripBlocks, consumed } = detectTrip
    ? detectTriplets(notes, segs, totalCols)
    : { blocks: new Map<number, TripletBlock>(), consumed: new Array<boolean>(notes.length).fill(false) };

  const inTriplet = new Array<boolean>(totalCols + 16).fill(false);
  for (const tb of tripBlocks.values()) {
    for (let c = tb.startCol; c < tb.startCol + tb.spanCols && c < inTriplet.length; c++) {
      inTriplet[c] = true;
    }
  }

  let qEvents: QuantEvent[] = [];
  const gridBlick = gridStep * SV_COL16_BLICKS;
  for (let i = 0; i < notes.length; i++) {
    if (consumed[i]) continue;
    const n = notes[i];
    let col = Math.max(0, Math.round(n.onset / gridBlick) * gridStep);
    if (col >= totalCols) continue;
    if (inTriplet[col]) {
      while (col < totalCols && inTriplet[col]) col += gridStep;
      if (col >= totalCols) continue;
    }
    let endCol = Math.min(totalCols, Math.max(col + gridStep, Math.round(n.end / gridBlick) * gridStep));

    if (qEvents.length > 0) {
      const prev = qEvents[qEvents.length - 1];
      if (col === prev.col) {
        const nudged = col + gridStep;
        if (nudged < totalCols && !inTriplet[nudged]) {
          prev.endCol = nudged;
          col = nudged;
          endCol = Math.min(totalCols, Math.max(col + gridStep, endCol));
        } else {
          res.droppedOverlap++;
          if (n.pitch > prev.midi) {
            prev.midi = n.pitch;
            prev.lyric = n.lyrics;
            prev.phonemes = n.phonemes;
          }
          continue;
        }
      } else if (prev.endCol > col) {
        prev.endCol = col;
      } else if (snapGaps && prev.endCol < col) {
        let prevIdx = i - 1;
        while (prevIdx >= 0 && consumed[prevIdx]) prevIdx--;
        if (prevIdx >= 0) {
          const rawGap = n.onset - notes[prevIdx].end;
          if (rawGap >= 0 && rawGap < gridBlick / 2) {
            prev.endCol = col;
          }
        }
      }
    }
    qEvents.push({
      col,
      endCol,
      midi: n.pitch,
      lyric: n.lyrics,
      phonemes: n.phonemes,
      isAutoSplit: false,
    });
  }

  for (const ev of qEvents) {
    for (let c = ev.col + 1; c < ev.endCol && c < inTriplet.length; c++) {
      if (inTriplet[c]) {
        ev.endCol = c;
        break;
      }
    }
  }

  // Split single notes exceeding .tymp's 2-full-measure sustain cap
  const expanded: QuantEvent[] = [];
  for (const ev of qEvents) {
    let cur = ev;
    while (true) {
      const limit = twoMeasureColsAtCol(segs, cur.col);
      if (cur.endCol - cur.col <= limit) {
        expanded.push(cur);
        break;
      }
      const splitCol = cur.col + limit;
      if (splitCol >= totalCols || inTriplet[splitCol]) {
        expanded.push(cur);
        break;
      }
      expanded.push({ ...cur, endCol: splitCol });
      res.autoSplitCount++;
      cur = {
        col: splitCol,
        endCol: cur.endCol,
        midi: cur.midi,
        lyric: '-',
        phonemes: '',
        isAutoSplit: true,
      };
    }
  }
  qEvents = expanded;

  type TimelineItem = {
    col: number;
    endCol: number;
    normal?: QuantEvent;
    triplet?: TripletBlock;
  };
  const items: TimelineItem[] = qEvents.map((ev) => ({ col: ev.col, endCol: ev.endCol, normal: ev }));
  for (const tb of tripBlocks.values()) {
    const endCol = Math.min(totalCols, Math.max(tb.startCol + tb.spanCols, Math.round(tb.endBlick / SV_COL16_BLICKS)));
    items.push({ col: tb.startCol, endCol, triplet: tb });
  }
  items.sort((a, b) => a.col - b.col);

  const music = new Array<string>(totalCols).fill(' ');
  const aboveCol: Array<Array<"'" | '.'>> = Array.from({ length: totalCols }, () => []);
  const belowCol = new Array<string>(totalCols).fill(' ');

  const lyricEntries: Array<{ lyric: string; phonemes: string; gapBefore: number }> = [];
  const hasAnyRealLyric = items.some((it) => {
    if (it.normal) return Boolean(it.normal.lyric && !it.normal.isAutoSplit);
    if (it.triplet) return it.triplet.slots.some((s) => Boolean(s?.lyrics));
    return false;
  });

  let anchor: { step: string; octave: number } | null = null;
  let lastEndCol = 0;
  let placedFirst = false;

  const placeNote = (col: number, midi: number, lyr: string, ph: string, gapBefore: number) => {
    const mp = midiToPitchInKey(midi, ks, preferFlat);
    if (!placedFirst) {
      res.octaveBase = mp.octave;
      placedFirst = true;
    }
    const octSyms = solveOctaveSyms(mp.degree, mp.octave, ks, anchor);
    music[col] = String(mp.degree);
    if (octSyms.length > 0) aboveCol[col] = octSyms;
    if (mp.acc) belowCol[col] = mp.acc;
    anchor = { step: mp.step, octave: mp.octave };
    res.noteCount++;
    lyricEntries.push({ lyric: lyr, phonemes: ph, gapBefore });
  };

  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx];
    let gap = 0;
    if (idx === 0) {
      if (it.col > 0) {
        music[0] = '0';
        gap = it.col;
      }
    } else if (it.col > lastEndCol) {
      gap = it.col - lastEndCol;
      if (lastEndCol < totalCols && music[lastEndCol] === ' ') {
        music[lastEndCol] = '0';
      }
    }

    if (it.normal) {
      placeNote(it.normal.col, it.normal.midi, it.normal.lyric, it.normal.phonemes, gap);
      lastEndCol = it.endCol;
    } else if (it.triplet) {
      const tb = it.triplet;
      res.tripletCount++;
      let baseOff = 1;
      music[tb.startCol] = '%';
      if (tb.isDouble) {
        music[tb.startCol + 1] = '%';
        baseOff = 2;
      }
      for (let k = 0; k < 3; k++) {
        const sc = tb.startCol + baseOff + k;
        if (sc >= totalCols) break;
        const sn = tb.slots[k];
        if (sn) {
          const slotGap = k === 0 ? gap : !tb.slots[k - 1] && !tb.slotHolds[k - 1] ? 2 : 0;
          placeNote(sc, sn.pitch, sn.lyrics, sn.phonemes, slotGap);
        } else if (tb.slotHolds[k] && placedFirst) {
          music[sc] = '_';
        } else {
          music[sc] = '0';
        }
      }
      const nextCol = idx + 1 < items.length ? items[idx + 1].col : totalCols;
      const limit = twoMeasureColsAtCol(segs, tb.startCol);
      lastEndCol = Math.min(nextCol, Math.min(it.endCol, tb.startCol + limit));
    }
  }

  if (placedFirst && lastEndCol < totalCols && music[lastEndCol] === ' ') {
    music[lastEndCol] = '0';
  }

  let maxDepth = 1;
  for (let c = 0; c < totalCols; c++) {
    if (aboveCol[c].length > maxDepth) maxDepth = aboveCol[c].length;
  }
  const aboveRows: string[] = [];
  for (let lvl = maxDepth - 1; lvl >= 0; lvl--) {
    const row = new Array<string>(totalCols).fill(' ');
    for (let c = 0; c < totalCols; c++) {
      if (lvl < aboveCol[c].length) row[c] = aboveCol[c][lvl];
    }
    aboveRows.push(row.join('').replace(/ +$/, ''));
  }

  res.aboveRows = aboveRows;
  res.musicRow = music.join('').replace(/ +$/, '');
  res.belowRow = belowCol.join('').replace(/ +$/, '');
  if (hasAnyRealLyric) {
    const tokens = lyricEntries.map((le) => formatLyricToken(le.lyric, le.phonemes, preservePh));
    const gaps = lyricEntries.map((le) => le.gapBefore);
    res.lyricRow = serializeLyricLine(tokens, gaps);
  }
  return res;
}

function formatBPM(bpm: number): string {
  const rounded = Math.round(bpm);
  if (Math.abs(bpm - rounded) < 0.005) return String(rounded);
  return bpm.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

function buildRuler(segs: MeterSeg[], totalCols: number): string {
  const zone = new Array<string>(totalCols + 1).fill(' ');
  for (let si = 0; si < segs.length; si++) {
    const seg = segs[si];
    const endCol = si + 1 < segs.length ? Math.min(totalCols, segs[si + 1].startCol) : totalCols;
    const beatCols = seg.den > 0 && 16 % seg.den === 0 ? Math.max(1, Math.trunc(16 / seg.den)) : 4;
    for (let c = seg.startCol; c < endCol; c++) {
      const rel = c - seg.startCol;
      if (rel % seg.barCols === 0) zone[c] = '|';
      else if (rel % beatCols === 0) zone[c] = '.';
    }
  }
  return zone.join('').replace(/ +$/, '');
}

function buildHeaderDirectives(
  segs: MeterSeg[],
  tempos: SvpTempoSummary[],
  totalCols: number
): { music: string; thinned: number } {
  const byCol = new Map<number, string[]>();
  const add = (col: number, tok: string) => {
    const arr = byCol.get(col) ?? [];
    arr.push(tok);
    byCol.set(col, arr);
  };
  for (let i = 1; i < segs.length; i++) {
    if (segs[i].startCol > 0 && segs[i].startCol < totalCols) {
      add(segs[i].startCol, `|${segs[i].num}/${segs[i].den}`);
    }
  }
  let thinned = 0;
  let lastBPM = tempos[0]?.bpm ?? 120;
  for (let i = 1; i < tempos.length; i++) {
    const t = tempos[i];
    if (t.col <= 0 || t.col >= totalCols) continue;
    if (Math.abs(t.bpm - lastBPM) < 0.5) {
      thinned++;
      continue;
    }
    add(t.col, `|vb${formatBPM(t.bpm)}`);
    lastBPM = t.bpm;
  }
  if (byCol.size === 0) return { music: '', thinned };

  const cols = [...byCol.keys()].sort((a, b) => a - b);
  let maxLen = totalCols + 32;
  for (const c of cols) {
    const tok = byCol.get(c)!.join('');
    if (c + tok.length + 1 > maxLen) maxLen = c + tok.length + 1;
  }
  const zone = new Array<string>(maxLen).fill(' ');
  let occupiedUntil = -1;
  for (let c of cols) {
    const tok = byCol.get(c)!.join('');
    if (c <= occupiedUntil) {
      if (!tok.includes('/')) {
        thinned++;
        continue;
      }
      c = occupiedUntil + 1;
      while (c + tok.length >= zone.length) zone.push(' ');
    }
    for (let k = 0; k < tok.length; k++) zone[c + k] = tok[k];
    occupiedUntil = c + tok.length;
  }
  return { music: zone.join('').replace(/ +$/, ''), thinned };
}

function sanitizeTrackComment(name: string): string {
  const clean = name
    .replace(/\*\//g, '')
    .replace(/\/\*/g, '')
    .replace(/\|\|/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  const chars = Array.from(clean);
  return chars.length > 16 ? chars.slice(0, 16).join('') : clean;
}

function svpDisplayWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    const r = ch.codePointAt(0) ?? 0;
    if (
      r >= 0x1100 &&
      (r <= 0x115f ||
        r === 0x2329 ||
        r === 0x232a ||
        (r >= 0x2e80 && r <= 0xa4cf && r !== 0x303f) ||
        (r >= 0xac00 && r <= 0xd7a3) ||
        (r >= 0xf900 && r <= 0xfaff) ||
        (r >= 0xfe10 && r <= 0xfe19) ||
        (r >= 0xfe30 && r <= 0xfe6f) ||
        (r >= 0xff00 && r <= 0xff60) ||
        (r >= 0xffe0 && r <= 0xffe6))
    ) {
      w += 2;
    } else {
      w += 1;
    }
  }
  return w;
}

function padHead(head: string, music: string): string {
  const dw = svpDisplayWidth(head);
  const h = dw < SVP_HEAD_WIDTH ? head + ' '.repeat(SVP_HEAD_WIDTH - dw) : head;
  return `${h}||${music.replace(/ +$/, '')}`;
}

export function convertSvpBytesToTymp(
  buf: Uint8Array,
  fileName = 'imported.svp',
  opts: SvpImportOptions = {}
): SvpConvertResult {
  const doc = parseSvpDocument(buf, fileName);
  if (doc.tracks.length === 0) {
    throw new Error(`该 .svp 工程不包含任何可导入的人声/音符轨道（已跳过 ${doc.skippedAudioTracks} 条伴奏音频轨）`);
  }

  let selected: ParsedTrack[] = [];
  if (opts.trackIndices && opts.trackIndices.length > 0) {
    const seen = new Set<number>();
    for (const idx of opts.trackIndices) {
      if (idx >= 0 && idx < doc.tracks.length && !seen.has(idx)) {
        seen.add(idx);
        selected.push(doc.tracks[idx]);
      }
    }
  } else {
    selected = doc.tracks.filter((tr) => tr.rawNotes.length > 0 && (!tr.muted || Boolean(opts.includeMutedTracks)));
    if (selected.length === 0) {
      selected = doc.tracks.filter((tr) => tr.rawNotes.length > 0);
    }
  }
  if (selected.length === 0) {
    throw new Error('所选 .svp 轨道中没有任何可转换的音符');
  }

  const { key: ks } = resolveKey(doc, selected, opts);
  const preferFlat = opts.preferFlat ?? (ks.fifths < 0 || ks.isMinor);

  let maxBlick = 0;
  for (const tr of selected) {
    for (const n of tr.rawNotes) {
      if (n.end > maxBlick) maxBlick = n.end;
    }
  }
  const totalCols = computeTotalCols(doc.meters, maxBlick);

  const encoded: EncodedTrack[] = [];
  let totalNotes = 0;
  let totalTriplets = 0;
  let totalSplits = 0;
  let totalSkippedBreath = 0;
  let totalSkippedMuted = 0;
  let totalDroppedOverlap = 0;

  for (const tr of selected) {
    const enc = encodeTrack(tr, doc.meters, totalCols, ks, preferFlat, opts);
    totalSkippedBreath += enc.skippedBreath;
    totalSkippedMuted += enc.skippedMuted;
    totalDroppedOverlap += enc.droppedOverlap;
    if (enc.noteCount === 0) continue;
    totalNotes += enc.noteCount;
    totalTriplets += enc.tripletCount;
    totalSplits += enc.autoSplitCount;
    encoded.push(enc);
  }
  if (encoded.length === 0) {
    throw new Error('过滤静音与呼吸音符后，所选 .svp 轨道中没有剩余有效音符');
  }

  const title = (opts.title ?? '').trim() || doc.title;
  const initMeter = doc.meters[0];
  const initBPM = doc.tempos[0]?.bpm ?? 120;
  const ruler = buildRuler(doc.meters, totalCols);
  const { music: headerMusic, thinned: thinnedTempos } = buildHeaderDirectives(doc.meters, doc.tempos, totalCols);
  const groupHead = `{ |${initMeter.num}/${initMeter.den} |=${ks.keyToken} |vb${formatBPM(initBPM)} }`;

  const lines: string[] = [
    `${title} by Synthesizer V`,
    'instruments: PNO',
    padHead('#timestamp:', ruler),
    padHead(groupHead, headerMusic),
    padHead('chords,eg.C,Am,Bmin7:', ''),
  ];

  encoded.forEach((enc, i) => {
    for (const ar of enc.aboveRows) lines.push(padHead('', ar));
    const meta =
      i === 0
        ? `/*LV.pitch range of 1st note:*/ >${enc.octaveBase}`
        : (() => {
            const cname = sanitizeTrackComment(enc.name);
            return cname ? `[/*Harmony: ${cname}*/ >${enc.octaveBase}` : `[/*Harmony*/ >${enc.octaveBase}`;
          })();
    lines.push(padHead(meta, enc.musicRow));
    lines.push(padHead('', enc.belowRow));
    lines.push(padHead('/*lyrics*/', enc.lyricRow));
  });
  lines.push(padHead('}', ''));

  const warnings = [...doc.warnings];
  if (totalDroppedOverlap > 0) warnings.push(`合并了 ${totalDroppedOverlap} 处同刻重叠音符（保留最高音）`);
  if (thinnedTempos > 0) warnings.push(`自动抽稀了 ${thinnedTempos} 处密集/微幅曲速点`);
  if (totalSplits > 0) warnings.push(`将 ${totalSplits} 个超过两小节的长持音自动拆分为连音续唱（歌词 -）`);

  const logParts = [`已导入 .svp：${encoded.length} 条声部 / ${totalNotes} 个音符（调号 |= ${ks.keyToken}）`];
  if (totalTriplets > 0) logParts.push(`三连音 ${totalTriplets} 组`);
  if (doc.skippedAudioTracks > 0) logParts.push(`跳过 ${doc.skippedAudioTracks} 条音频伴奏轨`);
  if (totalSkippedBreath > 0) logParts.push(`过滤 ${totalSkippedBreath} 个呼吸占位`);

  return {
    tympText: `${lines.join('\n')}\n`,
    log: logParts.join(' · '),
    keyUsed: ks.keyToken,
    trackCount: encoded.length,
    noteCount: totalNotes,
    tripletCount: totalTriplets,
    autoSplitCount: totalSplits,
    skippedAudioTracks: doc.skippedAudioTracks,
    skippedBreathNotes: totalSkippedBreath,
    skippedMutedNotes: totalSkippedMuted,
    droppedOverlaps: totalDroppedOverlap,
    thinnedTempos,
    warnings,
  };
}
