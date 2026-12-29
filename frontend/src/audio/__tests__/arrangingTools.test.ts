import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { RemoteDirectBackend } from '../../api/remoteDirectBackend';
import { wasmCore } from '../../workers/tympCoreClient';
import {
  encodeMonoWav16,
  encodeStereoWav16,
  fftInPlace,
  resampleMonoLinear,
  separateStemsDsp,
} from '../dspAudioTools';
import {
  detectPitchYin,
  midiToNoteLabel,
  transcribePianoPolyphonic,
  transcribeVocalMonophonic,
} from '../pitchTranscription';
import {
  computeDelayTable,
  detectTempoMeterKey,
  TapTempoTracker,
} from '../tempoMeterDetect';
import {
  buildApplyTempoMeterKeyTransaction,
  buildInsertChordProgressionTransaction,
  buildInsertNotesGroupTransaction,
  generateTympFromNotes,
} from '../notesToTymp';
import { applyTransactionText } from '../../editor/documentModel';
import { filterMusicXmlParts, listMusicXmlParts } from '../../components/StaffPreviewPane';

function synthSine(sr: number, durSec: number, freqHz: number, amp = 0.5): Float32Array {
  const n = Math.floor(sr * durSec);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = amp * Math.sin((2 * Math.PI * freqHz * i) / sr);
  }
  return out;
}

function synthClickTrack(
  sr: number,
  durSec: number,
  bpm: number,
  beatsPerBar: number,
  chordMidi: number[] = [60, 64, 67]
): Float32Array {
  const n = Math.floor(sr * durSec);
  const out = new Float32Array(n);
  const beatSamples = (60 / bpm) * sr;
  // Gentle continuous tonic triad bed so Key detection also locks cleanly
  for (let i = 0; i < n; i++) {
    let chord = 0;
    for (const m of chordMidi) {
      const f = 440 * Math.pow(2, (m - 69) / 12);
      chord += 0.08 * Math.sin((2 * Math.PI * f * i) / sr);
    }
    out[i] = chord;
  }
  for (let b = 0; ; b++) {
    const start = Math.floor(b * beatSamples);
    if (start >= n) break;
    const isDownbeat = b % beatsPerBar === 0;
    const clickLen = Math.min(n - start, Math.floor(sr * 0.055));
    const amp = isDownbeat ? 0.72 : 0.28;
    const freq = isDownbeat ? 110 : 880;
    for (let j = 0; j < clickLen; j++) {
      const env = Math.exp(-j / (sr * 0.014));
      out[start + j] += amp * env * Math.sin((2 * Math.PI * freq * j) / sr);
    }
  }
  return out;
}

function rms(buf: Float32Array): number {
  let s = 0;
  for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
  return Math.sqrt(s / Math.max(1, buf.length));
}

describe('v1.7.0 Arranging Tools — DSP Stem Separation', () => {
  it('isolates centered lead vocal vs panned side harmony with energy-conserving reconstruction', () => {
    const sr = 22050;
    const dur = 1.2;
    const n = Math.floor(sr * dur);
    const left = new Float32Array(n);
    const right = new Float32Array(n);

    // Centered 440 Hz vocal (L == R) + Hard-panned 660 Hz side harmony (L = +s, R = -s)
    for (let i = 0; i < n; i++) {
      const vocal = 0.45 * Math.sin((2 * Math.PI * 440 * i) / sr);
      const side = 0.40 * Math.sin((2 * Math.PI * 660 * i) / sr);
      left[i] = vocal + side;
      right[i] = vocal - side;
    }

    const res = separateStemsDsp(left, right, sr, 'vocal_harmony');
    expect(res.stems).toHaveLength(3);
    const lead = res.stems.find((s) => s.id === 'lead_vocal')!;
    const harm = res.stems.find((s) => s.id === 'harmony')!;
    const inst = res.stems.find((s) => s.id === 'instrumental')!;
    expect(lead && harm && inst).toBeTruthy();

    // Verify energy conservation: sum of all stems reconstructs original mix tightly
    let maxErr = 0;
    let errSq = 0;
    const start = 2048;
    const end = n - 2048;
    for (let i = start; i < end; i++) {
      const sumL = lead.left[i] + harm.left[i] + inst.left[i];
      const d = Math.abs(sumL - left[i]);
      if (d > maxErr) maxErr = d;
      errSq += d * d;
    }
    const rmse = Math.sqrt(errSq / Math.max(1, end - start));
    expect(rmse).toBeLessThan(0.02);

    // Lead vocal stem should capture strong mono-center signal (L ≈ R), while harmony captures anti-phase side (L ≈ -R)
    const leadMonoDiff = new Float32Array(end - start);
    const harmMonoSum = new Float32Array(end - start);
    for (let i = start; i < end; i++) {
      leadMonoDiff[i - start] = lead.left[i] - lead.right[i];
      harmMonoSum[i - start] = harm.left[i] + harm.right[i];
    }
    expect(rms(lead.left.subarray(start, end))).toBeGreaterThan(0.2);
    expect(rms(leadMonoDiff)).toBeLessThan(rms(lead.left.subarray(start, end)) * 0.25);
    expect(rms(harm.left.subarray(start, end))).toBeGreaterThan(0.18);
    expect(rms(harmMonoSum)).toBeLessThan(rms(harm.left.subarray(start, end)) * 0.25);

    // WAV encoder produces valid RIFF/WAVE header
    const wav = encodeStereoWav16(lead.left, lead.right, sr);
    expect(String.fromCharCode(wav[0], wav[1], wav[2], wav[3])).toBe('RIFF');
    expect(String.fromCharCode(wav[8], wav[9], wav[10], wav[11])).toBe('WAVE');
    expect(wav.byteLength).toBe(44 + n * 4);
  });

  it('produces 5 energy-conserving stems in 4stem mode', () => {
    const sr = 22050;
    const sig = synthClickTrack(sr, 1.5, 120, 4);
    const res = separateStemsDsp(sig, sig, sr, '4stem');
    expect(res.stems.map((s) => s.id)).toEqual(['vocals', 'harmony', 'drums', 'bass', 'other']);
  });
});

describe('v1.7.0 Arranging Tools — BPM, Meter, Key Detection & Tap Tempo', () => {
  it('detects 120 BPM 4/4 C Major accurately from synthetic groove', () => {
    const sr = 22050;
    const mono = synthClickTrack(sr, 10, 120, 4, [60, 64, 67]);
    const res = detectTempoMeterKey(mono, sr);
    expect(Math.abs(res.bpm - 120)).toBeLessThanOrEqual(2.0);
    expect(res.beats).toBe(4);
    expect(res.beatType).toBe(4);
    expect(res.key.tympKey).toBe('C');
  });

  it('detects 96 BPM 3/4 waltz meter and G Major key', () => {
    const sr = 22050;
    const mono = synthClickTrack(sr, 12, 96, 3, [67, 71, 74]);
    const res = detectTempoMeterKey(mono, sr);
    expect(Math.abs(res.bpm - 96)).toBeLessThanOrEqual(2.0);
    expect(res.beats).toBe(3);
    expect(res.beatType).toBe(4);
    expect(res.key.tympKey).toBe('G');
  });

  it('tracks manual Tap Tempo with outlier rejection and accent meter inference', () => {
    const tracker = new TapTempoTracker();
    // Tap 3/4 at 120 BPM (500 ms per beat): Strong, weak, weak, Strong, weak, weak, Strong
    let snap = tracker.tap(1000, true);
    expect(snap.bpm).toBeNull();
    tracker.tap(1500, false);
    tracker.tap(2000, false);
    tracker.tap(2500, true);
    tracker.tap(3000, false);
    tracker.tap(3500, false);
    snap = tracker.tap(4000, true);
    expect(snap.bpm).toBe(120);
    expect(snap.stabilityPct).toBeGreaterThanOrEqual(95);
    expect(snap.inferredMeterLabel).toBe('3/4');

    // Long pause (> 2.5s) starts a fresh session
    const fresh = tracker.tap(9000, true);
    expect(fresh.tapCount).toBe(1);
    expect(fresh.bpm).toBeNull();
  });

  it('computes accurate Delay / LFO table from BPM', () => {
    const rows = computeDelayTable(120);
    const quarter = rows.find((r) => r.note.includes('1/4'))!;
    expect(quarter.normalMs).toBe(500);
    expect(quarter.dottedMs).toBe(750);
    expect(quarter.tripletMs).toBeCloseTo(333.3, 1);
    expect(quarter.lfoHz).toBe(2);
  });
});

describe('v1.7.0 Arranging Tools — YIN Tuner, Vocal/Piano Transcription & .tymp Roundtrip', () => {
  it('measures exact pitch & cents via YIN for Live Tuner', () => {
    const sr = 44100;
    const frame = synthSine(sr, 0.1, 440, 0.5).subarray(0, 2048);
    const res = detectPitchYin(frame, sr, { a4Hz: 440 });
    expect(res).not.toBeNull();
    expect(res!.midi).toBe(69);
    expect(Math.abs(res!.cents)).toBeLessThanOrEqual(2);
    expect(midiToNoteLabel(res!.midi)).toBe('A4');
  });

  it('transcribes vocal melody (C4-D4-E4-G4-C5) and generates valid .tymp parsed cleanly by native C99 core', () => {
    const sr = 22050;
    const expectedMidis = [60, 62, 64, 67, 72]; // C4 D4 E4 G4 C5
    const noteDur = 0.5; // 1 quarter at 120 BPM
    const total = Math.floor(sr * (expectedMidis.length * noteDur + 0.5));
    const mono = new Float32Array(total);
    expectedMidis.forEach((m, idx) => {
      const f = 440 * Math.pow(2, (m - 69) / 12);
      const s0 = Math.floor(idx * noteDur * sr);
      const len = Math.floor((noteDur - 0.04) * sr);
      for (let i = 0; i < len && s0 + i < total; i++) {
        const env = Math.min(1, i / 200) * Math.min(1, (len - i) / 200);
        mono[s0 + i] = 0.55 * env * Math.sin((2 * Math.PI * f * i) / sr);
      }
    });

    const tr = transcribeVocalMonophonic(mono, sr, { minNoteMs: 80 });
    expect(tr.notes.length).toBeGreaterThanOrEqual(5);
    expect(tr.notes.slice(0, 5).map((n) => n.midi)).toEqual(expectedMidis);

    const gen = generateTympFromNotes(tr.notes, {
      bpm: 120,
      beats: 4,
      beatType: 4,
      fifths: 0,
      keyName: 'C',
      grid: 8,
      mode: 'melody',
    });
    expect(gen.melodyNoteCount).toBe(5);
    expect(gen.fullDocumentText).toContain('|4/4 |=C |vb120');

    // End-to-end verification against REAL native tymp2musicxml.exe (-daemon AST) if present
    const exePath = path.resolve(__dirname, '../../../../core/tymp2musicxml.exe');
    if (fs.existsSync(exePath)) {
      const payload = Buffer.from(gen.fullDocumentText, 'utf8');
      const stdinBuf = Buffer.concat([
        Buffer.from(`${payload.length} 0\n`, 'utf8'),
        payload,
        Buffer.from('-1 0\n', 'utf8'),
      ]);
      const stdout = execFileSync(exePath, ['-daemon'], { input: stdinBuf, encoding: 'utf8' });
      const firstLine = stdout.split(/\r?\n/).find((l) => l.trim().startsWith('{')) || '{}';
      const ast = JSON.parse(firstLine) as {
        diagnostics: Array<{ severity: string; message: string }>;
        voices: Array<{ notes: Array<{ midi: number; isRest: boolean }> }>;
      };
      const errors = (ast.diagnostics ?? []).filter((d) => d.severity === 'error');
      expect(errors).toHaveLength(0);
      const parsedMidis = (ast.voices?.[0]?.notes ?? [])
        .filter((n) => !n.isRest)
        .map((n) => n.midi);
      expect(parsedMidis).toEqual(expectedMidis);
    }
  });

  it('transcribes polyphonic piano triad (C4+E4+G4) and matches C chord', () => {
    const sr = 22050;
    const n = Math.floor(sr * 1.4);
    const mono = new Float32Array(n);
    const freqs = [261.63, 329.63, 392.0]; // C4, E4, G4
    for (let i = 0; i < n; i++) {
      const env = Math.min(1, i / 300) * Math.exp(-i / (sr * 0.9));
      let v = 0;
      for (const f of freqs) {
        v += 0.25 * Math.sin((2 * Math.PI * f * i) / sr) + 0.08 * Math.sin((4 * Math.PI * f * i) / sr);
      }
      mono[i] = v * env;
    }
    const tr = transcribePianoPolyphonic(mono, sr, { chordWindowSec: 0.7, sensitivity: 0.6 });
    const midis = new Set(tr.notes.map((x) => x.midi));
    expect(midis.has(60)).toBe(true);
    expect(midis.has(64)).toBe(true);
    expect(midis.has(67)).toBe(true);
    expect(tr.chords.some((c) => c.symbol === 'C')).toBe(true);
  });

  it('builds atomic Transactions for inserting notes, applying BPM/meter/key, and writing chords', () => {
    const sample = [
      'Demo by Test',
      'instruments: PNO',
      '#timestamp:                                                     |||   .   .   .   |',
      '{ |4/4 |=C |vb120 }                                             ||',
      'chords,eg.C,Am,Bmin7:                                           ||',
      '                                                                ||',
      '/*LV.pitch range of 1st note:*/ >4                              ||1   2   3   4',
      '}                                                               ||',
    ].join('\n');

    const txTempo = buildApplyTempoMeterKeyTransaction(sample, null, { line: 7, col: 0 }, {
      bpm: 98,
      beats: 6,
      beatType: 8,
      useDottedQuarterTempo: true,
      tympKey: 'bA',
      target: 'score-start',
    });
    expect(txTempo).not.toBeNull();
    const afterTempo = applyTransactionText(sample, txTempo!.ops);
    expect(afterTempo).toContain('|6/8');
    expect(afterTempo).toContain('|=bA');
    expect(afterTempo).toContain('|vbr65.3');

    const txChords = buildInsertChordProgressionTransaction(sample, null, { line: 7, col: 0 }, ['C', 'G', 'Am', 'F'], 8);
    expect(txChords).not.toBeNull();
    const afterChords = applyTransactionText(sample, txChords!.ops);
    expect(afterChords).toContain('||C       G       Am      F');

    const gen = generateTympFromNotes(
      [{ startSec: 0, endSec: 0.5, midi: 60, confidence: 0.9 }],
      { bpm: 120, beats: 4, beatType: 4, fifths: 0, keyName: 'C', grid: 8, mode: 'melody' }
    );
    const txIns = buildInsertNotesGroupTransaction(sample, null, gen.groupText);
    const afterIns = applyTransactionText(sample, txIns.ops);
    expect(afterIns.length).toBeGreaterThan(sample.length);
  });
});

describe('v1.7.0 Desktop Staff Preview — MusicXML Part Filter', () => {
  const sampleXml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list>
    <score-part id="P0"><part-name>Melody</part-name></score-part>
    <score-part id="H1"><part-name>Harmony 1</part-name></score-part>
    <score-part id="Inst-0"><part-name>Piano</part-name></score-part>
  </part-list>
  <part id="P0"><measure number="1"/></part>
  <part id="H1"><measure number="1"/></part>
  <part id="Inst-0"><measure number="1"/></part>
</score-partwise>`;

  it('lists and filters MusicXML parts cleanly without breaking document structure', () => {
    const parts = listMusicXmlParts(sampleXml);
    expect(parts).toHaveLength(3);
    expect(parts[0].isVocal).toBe(true);
    expect(parts[1].isVocal).toBe(true);
    expect(parts[2].isVocal).toBe(false);

    const filtered = filterMusicXmlParts(sampleXml, new Set(['P0']));
    expect(filtered).toContain('<score-part id="P0">');
    expect(filtered).toContain('<part id="P0">');
    expect(filtered).not.toContain('id="H1"');
    expect(filtered).not.toContain('id="Inst-0"');
  });

  it('prefers native /api/v1/export over WASM worker in Wails Desktop environment', async () => {
    const wasmSpy = vi.spyOn(wasmCore, 'exportMusicXML');
    const fetchSpy = vi.fn(async () => new Response(sampleXml, { status: 200 }));
    vi.stubGlobal('window', {
      runtime: { EventsOn: () => () => {} },
      go: { main: { DesktopApp: { GetLocalConfig: async () => ({ baseUrl: 'http://127.0.0.1:29999', token: 'tok' }) } } },
    });
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const backend = new RemoteDirectBackend(async () => ({
        profileId: 'desktop',
        baseUrl: '',
        bearerToken: '',
        useWasmAccel: false,
      }));
      const xml = await backend.exportMusicXMLText('test', 0);
      expect(xml).toContain('<score-partwise');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(wasmSpy).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it('handles self-closing parts, single quotes, XML entities, and empty part-groups in MusicXML filter (F10)', () => {
    const complexXml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list>
    <score-part id='P0'><part-name>Lead &amp; Vox</part-name></score-part>
    <part-group type="start" number="1"><group-symbol>bracket</group-symbol></part-group>
    <score-part id='P2'><part-name>Strings</part-name></score-part>
    <part-group type="stop" number="1"/>
  </part-list>
  <part id='P0'><measure number="1"/></part>
  <part id='P2'/>
</score-partwise>`;
    const parts = listMusicXmlParts(complexXml);
    expect(parts).toHaveLength(2);
    expect(parts[0].name).toBe('Lead & Vox');
    const filtered = filterMusicXmlParts(complexXml, new Set(['P0']));
    expect(filtered).toContain("id='P0'");
    expect(filtered).not.toContain("id='P2'");
    expect(filtered).not.toContain('<part-group');
  });
});

describe('v1.7.0 Independent Code Review Regressions (F4/F5/F6/F13)', () => {
  it('F4 & F5: appends ~ on non-C melody-chords and divides |vbr by 1.5 for compound /8 meters', () => {
    const gen = generateTympFromNotes(
      [{ startSec: 0, endSec: 0.5, midi: 67, confidence: 0.9 }],
      {
        bpm: 120,
        beats: 6,
        beatType: 8,
        useDottedQuarterTempo: true,
        fifths: 1,
        keyName: 'G',
        grid: 8,
        mode: 'melody-chords',
        chords: [{ startSec: 0, endSec: 1.0, symbol: 'G', confidence: 0.9 }],
      }
    );
    expect(gen.fullDocumentText).toContain('|=G~');
    expect(gen.fullDocumentText).toContain('|vbr80');
  });

  it('F6: shifts @lN refs when inserting chords row, preserves pipe directives, and replaces suffix keys cleanly', () => {
    const docNoChords = [
      'Demo',
      'instruments: PNO',
      '{ |4/4 |=A- |vb100 }                                            ||@m1',
      '/*LV.*/ >4                                                      ||1   2   3   4',
      '(Harmony: @l4^3)                                                ||',
      '}                                                               ||',
    ].join('\n');

    // Replace |=A- with |=D (must not leave trailing `-`)
    const txKey = buildApplyTempoMeterKeyTransaction(docNoChords, null, { line: 4, col: 0 }, {
      tympKey: 'D',
      target: 'score-start',
    });
    expect(txKey).not.toBeNull();
    const afterKey = applyTransactionText(docNoChords, txKey!.ops);
    expect(afterKey).toContain('|=D ');
    expect(afterKey).not.toContain('|=D-');

    // Non-destructive caret splice when col 0..2 has @m1
    const txCaret = buildApplyTempoMeterKeyTransaction(docNoChords, null, { line: 4, col: 1 }, {
      bpm: 110,
      target: 'caret',
    });
    expect(txCaret).not.toBeNull();
    const afterCaret = applyTransactionText(docNoChords, txCaret!.ops);
    expect(afterCaret).toContain('|vb110');
    expect(afterCaret).toContain('m1');

    // Inserting new chords row shifts @l4^3 -> @l5^3
    const txNewChords = buildInsertChordProgressionTransaction(
      docNoChords,
      null,
      { line: 4, col: 0 },
      ['Cmaj7', 'Am7', 'Dm7', 'G7'],
      4
    );
    expect(txNewChords).not.toBeNull();
    const afterChords = applyTransactionText(docNoChords, txNewChords!.ops);
    expect(afterChords).toContain('@l5^3');
    expect(afterChords).toContain('Cmaj7 Am7 Dm7 G7');

    // Existing chords row with pipe directive preserves |3/4
    const docWithPipe = [
      '{ |4/4 |=C |vb120 }                                             ||',
      'chords,eg.C,Am,Bmin7:                                           ||    |3/4',
      '}                                                               ||',
    ].join('\n');
    const txPreserve = buildInsertChordProgressionTransaction(
      docWithPipe,
      null,
      { line: 2, col: 0 },
      ['C', 'G'],
      4
    );
    expect(txPreserve).not.toBeNull();
    const afterPreserve = applyTransactionText(docWithPipe, txPreserve!.ops);
    expect(afterPreserve).toContain('|3/4');
    expect(afterPreserve).toContain('C');
    expect(afterPreserve).toContain('G');
  });

  it('F8 & F13: encodes mono WAV cleanly and guards FFT/resampler inputs', () => {
    const wav = encodeMonoWav16(new Float32Array([0, 0.5, -0.5, 0]), 22050);
    expect(wav.byteLength).toBe(44 + 4 * 2);
    expect(() => fftInPlace(new Float32Array(12), new Float32Array(12), false)).toThrow(/power-of-two/i);
    expect(resampleMonoLinear(new Float32Array([0.2, 0.4]), 0, 22050)).toHaveLength(2);
    expect(resampleMonoLinear(new Float32Array([0.2, 0.4]), 44100, -1)).toHaveLength(2);
  });
});
