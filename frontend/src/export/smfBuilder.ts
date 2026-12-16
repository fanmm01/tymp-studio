/**
 * Pure TypeScript Standard MIDI File (SMF Type 1, 480 PPQN) builder.
 * Byte-exact parity port of `BuildSMFFromASTForWork` in `internal/converter/pipeline.go`
 * (1 col16 = 120 ticks, 1 tick60 = 8 ticks, cumulative tuplet group differencing,
 * chord onset sharing, tie merging, 0xFF 0x58 meter changes, 0xFF 0x51 tempo changes).
 */
import type { AstResponse } from '../api/types';

function writeVLQ(out: number[], value: number): void {
  let v = Math.max(0, Math.floor(value)) >>> 0;
  const tmp: number[] = [v & 0x7f];
  v >>>= 7;
  while (v > 0) {
    tmp.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  for (let i = tmp.length - 1; i >= 0; i--) out.push(tmp[i]);
}

function writeU16BE(out: number[], v: number): void {
  out.push((v >>> 8) & 0xff, v & 0xff);
}

function writeU32BE(out: number[], v: number): void {
  out.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
}

interface MidiEv {
  tick: number;
  order: number;
  seq: number;
  data: number[];
}

function encodeTrack(evs: MidiEv[]): number[] {
  evs.sort((a, b) => a.tick - b.tick || a.order - b.order || a.seq - b.seq);
  const body: number[] = [];
  let prev = 0;
  for (const e of evs) {
    const d = Math.max(0, e.tick - prev);
    writeVLQ(body, d);
    for (const b of e.data) body.push(b);
    prev = e.tick;
  }
  writeVLQ(body, 0);
  body.push(0xff, 0x2f, 0x00);

  const trk: number[] = [0x4d, 0x54, 0x72, 0x6b]; // "MTrk"
  writeU32BE(trk, body.length);
  for (const b of body) trk.push(b);
  return trk;
}

function beatTypeToDD(beatType: number): number {
  switch (beatType) {
    case 1: return 0;
    case 2: return 1;
    case 4: return 2;
    case 8: return 3;
    case 16: return 4;
    case 32: return 5;
    default: return 2;
  }
}

export function buildSmfFromAst(ast: AstResponse, workIdx = 0): Uint8Array {
  const tracks: number[][] = [];
  let evSeq = 0;

  // Track 0: tempo & meter map
  const metaEvs: MidiEv[] = [];
  const tempoChanges: { tick: number; prio: number; seq: number; bpm: number }[] = [];
  let hasMeter = false;
  let lastB = -1;
  let lastBT = -1;

  const segs = (ast.timeSegs ?? [])
    .filter((ts) => ts.work === workIdx)
    .map((ts, idx) => ({ ts, idx }))
    .sort((a, b) => a.ts.startCol - b.ts.startCol || a.idx - b.idx);

  let prevSegTempo = -1;
  for (let sIdx = 0; sIdx < segs.length; sIdx++) {
    const { ts } = segs[sIdx];
    const tk = ts.startCol * 120;
    if (ts.beats > 0 && ts.beatType > 0 && (ts.beats !== lastB || ts.beatType !== lastBT)) {
      metaEvs.push({
        tick: tk,
        order: 0,
        seq: evSeq++,
        data: [0xff, 0x58, 0x04, ts.beats & 0xff, beatTypeToDD(ts.beatType), 24, 8],
      });
      lastB = ts.beats;
      lastBT = ts.beatType;
      hasMeter = true;
    }
    // Pure meter-change segments (tempoValid === false) must NEVER clobber an earlier |vbN tempo!
    const explicitTempo =
      sIdx === 0 ||
      ts.tempoValid === true ||
      (ts.tempoValid === undefined && ts.tempo !== prevSegTempo);
    if (ts.tempo > 0 && explicitTempo) {
      tempoChanges.push({ tick: tk, prio: 0, seq: evSeq++, bpm: ts.tempo });
    }
    if (ts.tempo > 0) prevSegTempo = ts.tempo;
  }

  for (const d of ast.directions ?? []) {
    if (d.work === workIdx && d.kind === 'tempo' && d.tempo > 0) {
      const tk = Math.max(0, d.col * 120);
      tempoChanges.push({ tick: tk, prio: 1, seq: evSeq++, bpm: d.tempo });
    }
  }

  if (!hasMeter) {
    metaEvs.push({ tick: 0, order: 0, seq: evSeq++, data: [0xff, 0x58, 0x04, 4, 2, 24, 8] });
  }
  if (tempoChanges.length === 0) {
    tempoChanges.push({ tick: 0, prio: 0, seq: evSeq++, bpm: 120 });
  }

  tempoChanges.sort((a, b) => a.tick - b.tick || a.prio - b.prio || a.seq - b.seq);
  const collapsed: typeof tempoChanges = [];
  for (const tc of tempoChanges) {
    if (collapsed.length > 0 && collapsed[collapsed.length - 1].tick === tc.tick) {
      collapsed[collapsed.length - 1] = tc;
    } else {
      collapsed.push(tc);
    }
  }

  let lastUspq = 0;
  for (const tc of collapsed) {
    const bpm = !Number.isFinite(tc.bpm) || tc.bpm < 1 ? 120 : tc.bpm;
    const rawUspq = Math.floor(60000000.0 / bpm + 0.5);
    const uspq = Math.max(1, Math.min(0xffffff, rawUspq)) >>> 0;
    if (uspq !== lastUspq) {
      metaEvs.push({
        tick: tc.tick,
        order: 0,
        seq: evSeq++,
        data: [0xff, 0x51, 0x03, (uspq >>> 16) & 0xff, (uspq >>> 8) & 0xff, uspq & 0xff],
      });
      lastUspq = uspq;
    }
  }
  tracks.push(encodeTrack(metaEvs));

  let chanIdx = 0;
  for (const v of ast.voices ?? []) {
    if (v.workIdx !== workIdx || v.isEmpty) continue;
    let ch = 9;
    if (v.kind === 0) {
      if (chanIdx === 9) chanIdx++;
      ch = chanIdx % 16;
      if (ch === 9) ch = 10;
      chanIdx++;
    }
    const evs: MidiEv[] = [];
    if (v.kind === 0) {
      const prog = Math.max(0, Math.min(127, (v.program || 1) - 1));
      evs.push({ tick: 0, order: 0, seq: evSeq++, data: [0xc0 | ch, prog] });
    }

    const ordered = (v.notes ?? []).map((n, idx) => ({ n, idx }));
    ordered.sort((a, b) => {
      if (a.n.col !== b.n.col) return a.n.col - b.n.col;
      if (a.n.grpId !== b.n.grpId && a.n.grpId > 0 && b.n.grpId > 0) return a.n.grpId - b.n.grpId;
      if (a.n.grpId === b.n.grpId && a.n.grpId > 0 && a.n.grpOrd !== b.n.grpOrd) return a.n.grpOrd - b.n.grpOrd;
      return a.idx - b.idx;
    });

    const spans: { on: number; off: number; midi: number; tieStart: boolean; tieStop: boolean }[] = [];
    let curGID = 0;
    let grpBase = 0;
    let grpAccNum = 0;
    let grpDen = 1;
    let grpPrevEnd = 0;
    let anchorOn = 0;
    let anchorDur = 120;
    let hasAnchor = false;

    for (const { n } of ordered) {
      let on: number;
      let dur: number;
      if (n.isChord && hasAnchor) {
        on = anchorOn;
        dur = anchorDur;
      } else {
        let dnum = n.durNum;
        let dden = n.durDen > 0 ? n.durDen : 1;
        if (dnum <= 0) {
          dnum = (n.dur > 0 ? n.dur : 1) * 15;
          dden = 1;
        }
        if (n.grpId > 0) {
          if (n.grpId !== curGID) {
            curGID = n.grpId;
            grpBase = n.col * 120;
            grpAccNum = 0;
            grpDen = dden;
            grpPrevEnd = grpBase;
          }
          if (dden === grpDen) {
            grpAccNum += dnum;
            const newEnd = grpBase + Math.trunc((grpAccNum * 8) / grpDen);
            on = grpPrevEnd;
            dur = newEnd - grpPrevEnd;
            grpPrevEnd = newEnd;
          } else {
            grpBase = grpPrevEnd;
            grpDen = dden;
            grpAccNum = dnum;
            const newEnd = grpBase + Math.trunc((grpAccNum * 8) / grpDen);
            on = grpBase;
            dur = newEnd - grpBase;
            grpPrevEnd = newEnd;
          }
        } else {
          curGID = 0;
          on = n.col * 120;
          dur = Math.trunc((dnum * 8) / dden);
        }
        if (dur < 1) dur = 1;
        anchorOn = on;
        anchorDur = dur;
        hasAnchor = true;
      }

      if (n.isRest || n.midi < 0 || n.midi > 127) continue;
      const sn = { on, off: on + dur, midi: n.midi, tieStart: n.tieStart, tieStop: n.tieStop };
      let merged = false;
      if (sn.tieStop) {
        for (let k = spans.length - 1; k >= 0; k--) {
          if (spans[k].midi === sn.midi && spans[k].tieStart && sn.on >= spans[k].off - 2 && sn.on <= spans[k].off + 2) {
            spans[k].off = sn.off;
            spans[k].tieStart = sn.tieStart;
            merged = true;
            break;
          }
        }
      }
      if (!merged) spans.push(sn);
    }

    for (const sn of spans) {
      const off = sn.off <= sn.on ? sn.on + 1 : sn.off;
      evs.push({ tick: sn.on, order: 2, seq: evSeq++, data: [0x90 | ch, sn.midi & 0x7f, 92] });
      evs.push({ tick: off, order: 1, seq: evSeq++, data: [0x80 | ch, sn.midi & 0x7f, 0] });
    }
    tracks.push(encodeTrack(evs));
  }

  const out: number[] = [0x4d, 0x54, 0x68, 0x64]; // "MThd"
  writeU32BE(out, 6);
  writeU16BE(out, 1);
  writeU16BE(out, tracks.length);
  writeU16BE(out, 480);
  for (const t of tracks) {
    for (const b of t) out.push(b);
  }
  return new Uint8Array(out);
}
