import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AstNote, AstResponse, AstVoice } from '../../api/types';
import {
  audioEngine,
  buildTimeline,
  computeVoiceNoteSpans,
  extractNotes,
  getActiveTempoAt,
  KEEP_ALIVE_GAIN,
} from '../AudioEngine';

function makeNote(partial: Partial<AstNote> & { col: number; midi: number }): AstNote {
  return {
    dur: 4,
    durNum: 60,
    durDen: 1,
    grpId: 0,
    grpOrd: 0,
    step: 'C',
    alter: 0,
    octave: 4,
    degree: 1,
    isRest: false,
    isChord: false,
    noLyric: false,
    pct: 0,
    tmActual: 0,
    tmNormal: 0,
    tupletPos: 0,
    tieStart: false,
    tieStop: false,
    tieLyric: false,
    lyricSlot: -1,
    originKind: 0,
    srcLine: 5,
    srcSym: 0,
    extraOct: 0,
    lyric: null,
    auxMarks: [],
    ...partial,
  };
}

function makeAst(
  notes: AstNote[],
  opts?: {
    timeSegs?: AstResponse['timeSegs'];
    directions?: AstResponse['directions'];
    maxCol?: number;
  }
): AstResponse {
  const voice: AstVoice = {
    index: 0,
    workIdx: 0,
    groupIdx: 0,
    line: 5,
    id: 'MEL',
    protoId: 'VOC',
    nameEn: 'Lead',
    nameZh: '主唱',
    program: 1,
    clef: 'G',
    kind: 0,
    unpitched: 0,
    transpose: 0,
    octaveBase: 4,
    isMelody: true,
    isHarmony: false,
    isAccomp: false,
    isEmpty: false,
    auxAboveLines: [],
    auxBelowLines: [],
    lyricLines: [],
    notes,
  };
  return {
    version: 1,
    headWidth: 10,
    parseMs: 0.2,
    works: [{ index: 0, title: 'Test', author: 'A', maxCol: opts?.maxCol ?? 16, maxMeasure: 1 }],
    groups: [{ index: 0, work: 0, headLine: 4, tailLine: 6, accompSplitLine: 0 }],
    timeSegs: opts?.timeSegs ?? [
      { work: 0, group: 0, startCol: 0, measureBase: 1, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 120 },
    ],
    rows: [],
    voices: [voice],
    chords: [],
    marks: [],
    directions: opts?.directions ?? [],
    diagnostics: [],
  };
}

describe('AudioEngine fractional timing (#6 & COLS_PER_QUARTER)', () => {
  it('schedules a 4/4 120 BPM quarter note as 500 ms (not 45 ms floor)', () => {
    const ast = makeAst([makeNote({ col: 0, dur: 4, durNum: 60, durDen: 1, midi: 60 })]);
    const tl = buildTimeline(ast, 0);
    const notes = extractNotes(ast, tl.colToSec, 0);
    expect(notes).toHaveLength(1);
    expect(notes[0].startSec).toBeCloseTo(0, 6);
    expect(notes[0].endSec).toBeCloseTo(0.5, 6);
    expect(notes[0].endSec - notes[0].startSec).toBeCloseTo(0.5, 6);
  });

  it('schedules [123] triplet sequentially across one quarter beat', () => {
    // 1 quarter beat = 4 cols = 60 tick60 -> 3 notes of 20 tick60 (60/3)
    const ast = makeAst([
      makeNote({ col: 0, dur: 1, durNum: 60, durDen: 3, grpId: 7, grpOrd: 0, midi: 60, tmActual: 3, tmNormal: 2 }),
      makeNote({ col: 0, dur: 1, durNum: 60, durDen: 3, grpId: 7, grpOrd: 1, midi: 62, tmActual: 3, tmNormal: 2 }),
      makeNote({ col: 0, dur: 1, durNum: 60, durDen: 3, grpId: 7, grpOrd: 2, midi: 64, tmActual: 3, tmNormal: 2 }),
    ]);
    const spans = computeVoiceNoteSpans(ast.voices[0].notes);
    expect(spans.map((s) => [s.startTick60, s.endTick60])).toEqual([
      [0, 20],
      [20, 40],
      [40, 60],
    ]);
    const tl = buildTimeline(ast, 0);
    const notes = extractNotes(ast, tl.colToSec, 0);
    expect(notes).toHaveLength(3);
    expect(notes[0].startSec).toBeCloseTo(0, 6);
    expect(notes[0].endSec).toBeCloseTo(1 / 6, 6);
    expect(notes[1].startSec).toBeCloseTo(1 / 6, 6);
    expect(notes[1].endSec).toBeCloseTo(2 / 6, 6);
    expect(notes[2].startSec).toBeCloseTo(2 / 6, 6);
    expect(notes[2].endSec).toBeCloseTo(0.5, 6);
  });

  it('shares onset & duration for simultaneous chord notes and merges contiguous ties', () => {
    const ast = makeAst([
      makeNote({ col: 0, dur: 4, durNum: 60, durDen: 1, midi: 60, tieStart: true }),
      makeNote({ col: 0, dur: 4, durNum: 60, durDen: 1, midi: 64, isChord: true }),
      makeNote({ col: 4, dur: 2, durNum: 30, durDen: 1, midi: 60, tieStop: true }),
    ]);
    const tl = buildTimeline(ast, 0);
    const notes = extractNotes(ast, tl.colToSec, 0);
    const c4 = notes.find((n) => n.midi === 60)!;
    const e4 = notes.find((n) => n.midi === 64)!;
    expect(c4.startSec).toBeCloseTo(0, 6);
    expect(c4.endSec).toBeCloseTo(0.75, 6); // 4 + 2 cols at 120 BPM = 750 ms
    expect(e4.startSec).toBeCloseTo(0, 6);
    expect(e4.endSec).toBeCloseTo(0.5, 6);
  });

  it('keeps steady eighth-note pulse across 4/4 -> 7/8 (accu=2) meter change', () => {
    const bpm = 66;
    const ast = makeAst(
      [
        makeNote({ col: 0, dur: 2, durNum: 30, durDen: 1, midi: 60 }), // 1 eighth in 4/4
        makeNote({ col: 16, dur: 2, durNum: 30, durDen: 1, midi: 62 }), // 1 eighth in 7/8 (accu=2)
      ],
      {
        maxCol: 30,
        timeSegs: [
          { work: 0, group: 0, startCol: 0, measureBase: 1, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: bpm },
          { work: 0, group: 0, startCol: 16, measureBase: 2, mcols: 14, beats: 7, beatType: 8, accu: 2, fifths: 0, isMinor: false, tempo: bpm },
        ],
      }
    );
    const tl = buildTimeline(ast, 0);
    const notes = extractNotes(ast, tl.colToSec, 0);
    const eighthSec = 60 / (bpm * 2);
    expect(notes[0].endSec - notes[0].startSec).toBeCloseTo(eighthSec, 6);
    expect(notes[1].endSec - notes[1].startSec).toBeCloseTo(eighthSec, 6);
  });

  it('integrates piecewise tempo change (|vb60) occurring mid-note', () => {
    // Quarter note cols 0..4: cols 0..2 at 120 BPM (0.25 s) + cols 2..4 at 60 BPM (0.5 s) = 0.75 s
    const ast = makeAst([makeNote({ col: 0, dur: 4, durNum: 60, durDen: 1, midi: 67 })], {
      directions: [{ kind: 'tempo', work: 0, col: 2, scope: 0, partRow: 0, level: 0, tempo: 60, text: 'vb60' }],
    });
    const tl = buildTimeline(ast, 0);
    const notes = extractNotes(ast, tl.colToSec, 0);
    expect(notes[0].startSec).toBeCloseTo(0, 6);
    expect(notes[0].endSec).toBeCloseTo(0.75, 6);
  });

  it('preserves |vb80 across mid-score meter changes (tempoValid: false) and resolves getActiveTempoAt accurately', () => {
    const ast = makeAst(
      [
        makeNote({ col: 0, dur: 4, durNum: 60, durDen: 1, midi: 60 }),   // 60 BPM -> 1.0s
        makeNote({ col: 12, dur: 4, durNum: 60, durDen: 1, midi: 62 }),  // 80 BPM -> 0.75s
        makeNote({ col: 24, dur: 4, durNum: 60, durDen: 1, midi: 64 }),  // after |4/4 -> still 80 BPM -> 0.75s!
        makeNote({ col: 40, dur: 4, durNum: 60, durDen: 1, midi: 65 }),  // after |3/4 -> still 80 BPM -> 0.75s!
        makeNote({ col: 52, dur: 4, durNum: 60, durDen: 1, midi: 67 }),  // |6/8 + |vb90 -> 90 BPM -> 2/3s
        makeNote({ col: 64, dur: 4, durNum: 60, durDen: 1, midi: 69 }),  // after |8/8 -> still 90 BPM -> 2/3s!
        makeNote({ col: 80, dur: 4, durNum: 60, durDen: 1, midi: 71 }),  // |vb60 -> 60 BPM -> 1.0s
        makeNote({ col: 96, dur: 4, durNum: 60, durDen: 1, midi: 72 }),  // after |4/4 -> still 60 BPM -> 1.0s!
      ],
      {
        maxCol: 112,
        timeSegs: [
          { work: 0, group: 0, startCol: 0, measureBase: 0, mcols: 12, beats: 3, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 60, tempoValid: true },
          { work: 0, group: 0, startCol: 24, measureBase: 2, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 80, tempoValid: false },
          { work: 0, group: 0, startCol: 40, measureBase: 3, mcols: 12, beats: 3, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 80, tempoValid: false },
          { work: 0, group: 0, startCol: 52, measureBase: 4, mcols: 12, beats: 6, beatType: 8, accu: 2, fifths: 0, isMinor: false, tempo: 90, tempoValid: false },
          { work: 0, group: 0, startCol: 64, measureBase: 5, mcols: 16, beats: 8, beatType: 8, accu: 2, fifths: 0, isMinor: false, tempo: 90, tempoValid: false },
          { work: 0, group: 0, startCol: 96, measureBase: 7, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 60, tempoValid: false },
        ],
        // Intentionally out-of-order (L4 C80 before L6 C52) as emitted by multi-row parser!
        directions: [
          { kind: 'tempo', work: 0, col: 0, scope: 0, partRow: -1, level: 0, tempo: 60, text: 'vb60' },
          { kind: 'tempo', work: 0, col: 12, scope: 0, partRow: -1, level: 0, tempo: 80, text: 'vb80' },
          { kind: 'tempo', work: 0, col: 80, scope: 0, partRow: -1, level: 0, tempo: 60, text: 'vb60' },
          { kind: 'tempo', work: 0, col: 52, scope: 0, partRow: 1, level: 0, tempo: 90, text: 'vb90' },
        ],
      }
    );

    const tl = buildTimeline(ast, 0);
    const notes = extractNotes(ast, tl.colToSec, 0);
    const durs = notes.map((n) => n.endSec - n.startSec);
    expect(durs[0]).toBeCloseTo(1.0, 6);
    expect(durs[1]).toBeCloseTo(0.75, 6);
    expect(durs[2]).toBeCloseTo(0.75, 6); // stayed 80 across |4/4!
    expect(durs[3]).toBeCloseTo(0.75, 6); // stayed 80 across |3/4!
    expect(durs[4]).toBeCloseTo(60 / 90, 6);
    expect(durs[5]).toBeCloseTo(60 / 90, 6); // stayed 90 across |8/8!
    expect(durs[6]).toBeCloseTo(1.0, 6);
    expect(durs[7]).toBeCloseTo(1.0, 6);

    // Exact colToSec <-> secToCol round-trip across every tempo/meter boundary
    for (const c of [0, 12, 24, 36, 40, 52, 64, 80, 96, 108]) {
      expect(tl.secToCol(tl.colToSec(c))).toBeCloseTo(c, 5);
    }

    // getActiveTempoAt matches buildTimeline everywhere (even with unsorted directions)
    expect(getActiveTempoAt(ast, 0, 0)).toBe(60);
    expect(getActiveTempoAt(ast, 0, 12)).toBe(80);
    expect(getActiveTempoAt(ast, 0, 30)).toBe(80);
    expect(getActiveTempoAt(ast, 0, 44)).toBe(80);
    expect(getActiveTempoAt(ast, 0, 52)).toBe(90);
    expect(getActiveTempoAt(ast, 0, 70)).toBe(90);
    expect(getActiveTempoAt(ast, 0, 80)).toBe(60);
    expect(getActiveTempoAt(ast, 0, 100)).toBe(60);
  });

  it('remains backward-compatible when older server omits tempoValid on meter-change segments', () => {
    // Legacy server AST: stale tempo=60 copied onto mid-score |4/4 segment with tempoValid undefined
    const ast = makeAst(
      [
        makeNote({ col: 16, dur: 4, durNum: 60, durDen: 1, midi: 60 }),
        makeNote({ col: 32, dur: 4, durNum: 60, durDen: 1, midi: 64 }),
      ],
      {
        maxCol: 48,
        timeSegs: [
          { work: 0, group: 0, startCol: 0, measureBase: 0, mcols: 12, beats: 3, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 60 },
          { work: 0, group: 0, startCol: 32, measureBase: 3, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 60 },
        ],
        directions: [
          { kind: 'tempo', work: 0, col: 16, scope: 0, partRow: -1, level: 0, tempo: 80, text: 'vb80' },
        ],
      }
    );
    const tl = buildTimeline(ast, 0);
    const notes = extractNotes(ast, tl.colToSec, 0);
    expect(notes[0].endSec - notes[0].startSec).toBeCloseTo(0.75, 6);
    expect(notes[1].endSec - notes[1].startSec).toBeCloseTo(0.75, 6); // NOT reset back to 1.0s!
    expect(getActiveTempoAt(ast, 0, 36)).toBe(80);
  });

  it('honors explicit continuation-group tempo (tempoValid: true) even when matching initial BPM', () => {
    const ast = makeAst(
      [
        makeNote({ col: 16, dur: 4, durNum: 60, durDen: 1, midi: 60 }), // 80 BPM -> 0.75s
        makeNote({ col: 32, dur: 4, durNum: 60, durDen: 1, midi: 62 }), // Group 2 explicit |vb60 -> 1.0s
      ],
      {
        maxCol: 48,
        timeSegs: [
          { work: 0, group: 0, startCol: 0, measureBase: 0, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 60, tempoValid: true },
          { work: 0, group: 1, startCol: 32, measureBase: 2, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 60, tempoValid: true },
        ],
        directions: [
          { kind: 'tempo', work: 0, col: 16, scope: 0, partRow: -1, level: 0, tempo: 80, text: 'vb80' },
        ],
      }
    );
    const tl = buildTimeline(ast, 0);
    const notes = extractNotes(ast, tl.colToSec, 0);
    expect(notes[0].endSec - notes[0].startSec).toBeCloseTo(0.75, 6);
    expect(notes[1].endSec - notes[1].startSec).toBeCloseTo(1.0, 6);
    expect(getActiveTempoAt(ast, 0, 20)).toBe(80);
    expect(getActiveTempoAt(ast, 0, 36)).toBe(60);
  });
});

describe('AudioEngine keep-alive dither & stop(notify, keepPosition)', () => {
  const origWindow = globalThis.window;
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;

  afterEach(() => {
    audioEngine.stop(false, false);
    audioEngine.setOptions({ keepAliveDither: true });
    vi.restoreAllMocks();
    if (origWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      globalThis.window = origWindow;
    }
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
  });

  function installFakeWebAudio() {
    let fakeTime = 1.0;
    const destination = { id: 'ctx.destination' };
    const createdGains: Array<{
      gain: {
        value: number;
        setValueAtTime: ReturnType<typeof vi.fn>;
        linearRampToValueAtTime: ReturnType<typeof vi.fn>;
        exponentialRampToValueAtTime: ReturnType<typeof vi.fn>;
        cancelScheduledValues: ReturnType<typeof vi.fn>;
        setTargetAtTime: ReturnType<typeof vi.fn>;
      };
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
      connectedTo: unknown[];
    }> = [];
    const createdBufferSources: Array<{
      buffer: unknown;
      loop: boolean;
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
      start: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
      onended: (() => void) | null;
    }> = [];

    class FakeAudioContext {
      sampleRate = 48000;
      state: 'running' | 'suspended' = 'running';
      destination = destination;
      get currentTime() {
        return fakeTime;
      }
      resume = vi.fn().mockResolvedValue(undefined);
      createGain = vi.fn(() => {
        const connectedTo: unknown[] = [];
        const node = {
          gain: {
            value: 1,
            setValueAtTime: vi.fn(),
            linearRampToValueAtTime: vi.fn(),
            exponentialRampToValueAtTime: vi.fn(),
            cancelScheduledValues: vi.fn(),
            setTargetAtTime: vi.fn(),
          },
          connectedTo,
          connect: vi.fn((dest: unknown) => {
            connectedTo.push(dest);
            return dest;
          }),
          disconnect: vi.fn(),
        };
        createdGains.push(node);
        return node;
      });
      createDynamicsCompressor = vi.fn(() => ({
        threshold: { value: 0 },
        ratio: { value: 1 },
        connect: vi.fn(),
      }));
      createBuffer = vi.fn((_ch: number, len: number) => {
        const arr = new Float32Array(len);
        return { getChannelData: () => arr };
      });
      createBufferSource = vi.fn(() => {
        const src = {
          buffer: null as unknown,
          loop: false,
          connect: vi.fn(),
          disconnect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(),
          onended: null as (() => void) | null,
        };
        createdBufferSources.push(src);
        return src;
      });
      createOscillator = vi.fn(() => ({
        type: 'sine',
        frequency: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
        connect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        onended: null as (() => void) | null,
      }));
      createBiquadFilter = vi.fn(() => ({
        type: 'lowpass',
        frequency: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
        connect: vi.fn(),
      }));
      createStereoPanner = vi.fn(() => ({
        pan: { setValueAtTime: vi.fn() },
        connect: vi.fn(),
      }));
    }

    (audioEngine as unknown as { ctx: unknown; keepAliveBuf: unknown }).ctx = null;
    (audioEngine as unknown as { keepAliveBuf: unknown }).keepAliveBuf = null;

    globalThis.window = {
      AudioContext: FakeAudioContext,
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    } as unknown as Window & typeof globalThis;
    globalThis.requestAnimationFrame = vi.fn(() => 1) as unknown as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = vi.fn() as unknown as typeof cancelAnimationFrame;

    return {
      destination,
      createdGains,
      createdBufferSources,
      advanceTime: (dt: number) => {
        fakeTime += dt;
      },
    };
  }

  it('routes inaudible -87 dB looped keep-alive dither directly to ctx.destination during play and audition', () => {
    const fake = installFakeWebAudio();
    const ast = makeAst([makeNote({ col: 0, dur: 4, midi: 60 })], { maxCol: 64 });

    audioEngine.setOptions({ keepAliveDither: true });
    audioEngine.play(ast, 0, () => {}, 0);

    expect(audioEngine.isKeepAliveActive()).toBe(true);
    const loopedSrc = fake.createdBufferSources.find((s) => s.loop);
    expect(loopedSrc).toBeDefined();
    const keepAliveGain = fake.createdGains.find(
      (g) =>
        g.connectedTo.includes(fake.destination) &&
        g.gain.linearRampToValueAtTime.mock.calls.some((args) => args[0] === KEEP_ALIVE_GAIN)
    );
    expect(keepAliveGain).toBeDefined();

    audioEngine.stop(false, false);
    expect(audioEngine.isKeepAliveActive()).toBe(false);

    audioEngine.auditionNote(60, 0, 0.2);
    expect(audioEngine.isKeepAliveActive()).toBe(true);

    audioEngine.setOptions({ keepAliveDither: false });
    expect(audioEngine.isKeepAliveActive()).toBe(false);
    audioEngine.auditionNote(62, 0, 0.2);
    expect(audioEngine.isKeepAliveActive()).toBe(false);
  });

  it('captures exact stopped column/sec when stop(true, true) and snaps back to start when stop(true, false)', () => {
    const fake = installFakeWebAudio();
    const ast = makeAst([makeNote({ col: 0, dur: 4, midi: 60 })], { maxCol: 64 });
    const ticks: Array<{ col: number; sec: number; playing: boolean }> = [];

    audioEngine.play(ast, 4, (col, sec, playing) => {
      ticks.push({ col, sec, playing });
    }, 0);
    fake.advanceTime(2.035);
    const stoppedKeep = audioEngine.stop(true, true);
    expect(stoppedKeep.col).toBeCloseTo(20, 1);
    expect(stoppedKeep.sec).toBeCloseTo(2.5, 1);
    expect(ticks[ticks.length - 1]).toEqual({
      col: stoppedKeep.col,
      sec: stoppedKeep.sec,
      playing: false,
    });

    ticks.length = 0;
    audioEngine.play(ast, 4, (col, sec, playing) => {
      ticks.push({ col, sec, playing });
    }, 0);
    fake.advanceTime(2.035);
    const stoppedSnap = audioEngine.stop(true, false);
    expect(stoppedSnap.col).toBeCloseTo(4, 2);
    expect(ticks[ticks.length - 1].col).toBeCloseTo(4, 2);
    expect(ticks[ticks.length - 1].playing).toBe(false);
  });
});
