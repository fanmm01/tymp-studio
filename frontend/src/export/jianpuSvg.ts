/**
 * Pure TypeScript A4 vector Jianpu (简谱) SVG engraver.
 * Exact parity port of `internal/jianpu/engraver.go` including per-measure dynamic widths
 * and inline stacked mid-score time-signature badges (e.g. `>7/8<`).
 */
import type { AstNote, AstResponse, AstTimeSeg, AstVoice } from '../api/types';
import { computeVoiceNoteSpans } from '../audio/AudioEngine';

export interface JianpuOptions {
  workIdx?: number;
  voiceIndices?: number[];
  measuresPerRow?: number;
  showChords?: boolean;
  showLyrics?: boolean;
  showFretboards?: boolean;
}

const GUITAR_FRETBOARDS: Record<string, number[]> = {
  C: [-1, 3, 2, 0, 1, 0],
  G: [3, 2, 0, 0, 0, 3],
  D: [-1, -1, 0, 2, 3, 2],
  A: [-1, 0, 2, 2, 2, 0],
  E: [0, 2, 2, 1, 0, 0],
  F: [1, 3, 3, 2, 1, 1],
  Am: [-1, 0, 2, 2, 1, 0],
  Em: [0, 2, 2, 0, 0, 0],
  Dm: [-1, -1, 0, 2, 3, 1],
  Bm: [-1, 2, 4, 4, 3, 2],
  G7: [3, 2, 0, 0, 0, 1],
  C7: [-1, 3, 2, 3, 1, 0],
  D7: [-1, -1, 0, 2, 1, 2],
  A7: [-1, 0, 2, 0, 2, 0],
  E7: [0, 2, 0, 1, 0, 0],
};

function renderMiniFretboard(raw: string, x: number, y: number): string {
  const key = raw.trim().replace(/\/[#b]?[A-G][#b]?$/, '');
  const frets = GUITAR_FRETBOARDS[key];
  if (!frets) return '';
  const w = 18;
  const h = 16;
  const sx = w / 5;
  const sy = h / 4;
  const out: string[] = [
    `<g class="jp-fret" transform="translate(${x.toFixed(1)},${y.toFixed(1)})">`,
    `<line x1="0" y1="0" x2="${w}" y2="0" stroke="#111827" stroke-width="1.4"/>`,
  ];
  for (let s = 0; s < 6; s++) {
    const lx = (s * sx).toFixed(1);
    out.push(`<line x1="${lx}" y1="0" x2="${lx}" y2="${h}" stroke="#6b7280" stroke-width="0.6"/>`);
  }
  for (let f = 1; f <= 4; f++) {
    const ly = (f * sy).toFixed(1);
    out.push(`<line x1="0" y1="${ly}" x2="${w}" y2="${ly}" stroke="#9ca3af" stroke-width="0.5"/>`);
  }
  for (let s = 0; s < 6; s++) {
    const fr = frets[s];
    const cx = (s * sx).toFixed(1);
    if (fr < 0) {
      out.push(`<text x="${cx}" y="-1.5" text-anchor="middle" font-size="4.5" fill="#6b7280">x</text>`);
    } else if (fr === 0) {
      out.push(`<circle cx="${cx}" cy="-2.5" r="1.1" fill="none" stroke="#374151" stroke-width="0.6"/>`);
    } else if (fr <= 4) {
      const cy = ((fr - 0.5) * sy).toFixed(1);
      out.push(`<circle cx="${cx}" cy="${cy}" r="1.4" fill="#111827"/>`);
    }
  }
  out.push('</g>');
  return out.join('');
}

export interface JianpuResult {
  pages: string[];
  html: string;
}

function escXML(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function keyLabel(fifths: number, isMinor: boolean): string {
  const maj = ['bC', 'bG', 'bD', 'bA', 'bE', 'bB', 'F', 'C', 'G', 'D', 'A', 'E', 'B', '#F', '#C'];
  const idx = Math.max(0, Math.min(14, fifths + 7));
  const k = maj[idx];
  return isMinor ? `1=${k} (小调)` : `1=${k}`;
}

function keyRootAlter(fifths: number, step: string): number {
  const ch = step[0] ?? '';
  const sharp = 'FCGDAEB';
  const flat = 'BEADGCF';
  if (fifths > 0) {
    for (let i = 0; i < fifths && i < 7; i++) if (sharp[i] === ch) return 1;
  } else if (fifths < 0) {
    for (let i = 0; i < -fifths && i < 7; i++) if (flat[i] === ch) return -1;
  }
  return 0;
}

function stepIdx(step: string): number {
  switch (step[0]) {
    case 'D': return 1;
    case 'E': return 2;
    case 'F': return 3;
    case 'G': return 4;
    case 'A': return 5;
    case 'B': return 6;
    default: return 0;
  }
}

function keyRootStepIdx(fifths: number): number {
  return (((fifths * 4) % 7) + 7) % 7;
}

function f1(n: number): string {
  return n.toFixed(1);
}

interface JianpuNoteSpan {
  nt: AstNote;
  startColF: number;
  endColF: number;
}

function activeSegAtCol(segs: readonly AstTimeSeg[], col: number): AstTimeSeg {
  let chosen = segs[0];
  for (const s of segs) {
    if (s.startCol <= col) chosen = s;
    else break;
  }
  return chosen;
}

export function renderJianpuSVG(doc: AstResponse, opts: JianpuOptions = {}): JianpuResult {
  const workIdx = opts.workIdx ?? 0;
  const mpr = opts.measuresPerRow && opts.measuresPerRow > 0 ? opts.measuresPerRow : 4;
  const showChords = opts.showChords !== false;
  const showLyrics = opts.showLyrics !== false;
  const showFretboards = Boolean(opts.showFretboards);

  const w =
    workIdx >= 0 && workIdx < (doc.works?.length ?? 0)
      ? doc.works[workIdx]
      : { index: 0, title: 'Untitled', author: '', maxMeasure: 1, maxCol: 16 };

  const workSegs: AstTimeSeg[] = [];
  for (const raw of doc.timeSegs ?? []) {
    if (raw.work === workIdx) {
      workSegs.push({
        ...raw,
        mcols: raw.mcols > 0 ? raw.mcols : 16,
        beats: raw.beats > 0 ? raw.beats : 4,
        beatType: raw.beatType > 0 ? raw.beatType : 4,
      });
    }
  }
  workSegs.sort((a, b) =>
    a.startCol !== b.startCol ? a.startCol - b.startCol : a.measureBase - b.measureBase
  );

  const defaultSeg: AstTimeSeg = {
    work: workIdx,
    group: 0,
    startCol: 0,
    measureBase: 0,
    mcols: 16,
    beats: 4,
    beatType: 4,
    accu: 4,
    fifths: 0,
    isMinor: false,
    tempo: 120,
  };
  const seg = workSegs.length > 0 ? { ...workSegs[0] } : defaultSeg;
  if (workSegs.length === 0) workSegs.push(seg);
  if (seg.mcols <= 0) seg.mcols = 16;
  if (seg.tempo <= 0) seg.tempo = 120;

  let voices: AstVoice[] = [];
  if (opts.voiceIndices && opts.voiceIndices.length > 0) {
    const want = new Set(opts.voiceIndices);
    voices = (doc.voices ?? [])
      .filter((v) => !v.isEmpty && v.workIdx === workIdx && want.has(v.index))
      .map((v) => ({ ...v, notes: [...(v.notes ?? [])] }));
  } else {
    voices = (doc.voices ?? [])
      .filter((v) => !v.isEmpty && v.workIdx === workIdx && (v.isMelody || v.isHarmony))
      .map((v) => ({ ...v, notes: [...(v.notes ?? [])] }));
    if (voices.length === 0) {
      voices = (doc.voices ?? [])
        .filter((v) => !v.isEmpty && v.workIdx === workIdx)
        .slice(0, 4)
        .map((v) => ({ ...v, notes: [...(v.notes ?? [])] }));
    }
  }
  if (voices.length === 0) {
    voices.push({
      index: 0,
      id: 'P0',
      protoId: '',
      nameEn: 'Melody',
      nameZh: '旋律',
      line: 1,
      groupIdx: 0,
      workIdx,
      isMelody: true,
      isHarmony: false,
      isAccomp: false,
      program: 1,
      kind: 0,
      unpitched: 0,
      clef: 'G',
      transpose: 0,
      octaveBase: 4,
      auxAboveLines: [],
      auxBelowLines: [],
      lyricLines: [],
      notes: [],
    });
  }

  const voiceSpans: JianpuNoteSpan[][] = voices.map((v) =>
    computeVoiceNoteSpans(v.notes).map((sp) => ({
      nt: sp.note,
      startColF: sp.startTick60 / 15.0,
      endColF: sp.endTick60 / 15.0,
    }))
  );

  const totalMeasures = Math.max(1, w.maxMeasure || 1);
  const pageW = 794.0;
  const pageH = 1123.0;
  const marginL = 52.0;
  const marginR = 38.0;
  const marginTop = 44.0;
  const marginBot = 46.0;
  const labelW = 58.0;
  const hasAnyRuby = showLyrics && voices.some((v) => (v.notes ?? []).some((n) => Boolean(n.lyricRuby)));
  const staffH = hasAnyRuby ? 66.0 : 56.0;
  const chordRowH = showFretboards ? 42.0 : 18.0;
  const sysGap = 26.0;

  const contentW = pageW - marginL - marginR - labelW;
  const sysH = voices.length * staffH + sysGap + (showChords ? chordRowH : 0);

  const pages: string[] = [];
  let parts: string[] = [];
  let pageNo = 0;
  let y = 0;

  const startPage = () => {
    pageNo++;
    parts = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${pageW.toFixed(0)} ${pageH.toFixed(0)}" width="210mm" height="297mm" style="background:#ffffff;font-family:'Noto Sans SC','Microsoft YaHei','PingFang SC',sans-serif">`,
      `<defs><style>.jp-num{font-family:'JetBrains Mono','Consolas','Noto Sans SC',monospace;font-weight:600;fill:#111827}.jp-note{cursor:pointer}.jp-note:hover .jp-num{fill:#2563eb}.jp-note.jp-active .jp-num,.jp-note.jp-active circle,.jp-note.jp-active .jp-lyr{fill:#4f46e5 !important;font-weight:700}.jp-lyr{font-size:11px;fill:#1f2937}.jp-ruby{font-size:7.5px;fill:#4b5563;font-family:'Inter','Segoe UI',sans-serif}.jp-orn{font-size:9px;font-weight:700;font-style:italic;fill:#1f2937}.jp-chd{font-family:'Inter','Segoe UI',sans-serif;font-size:10.5px;font-weight:700;fill:#374151}.jp-meta{font-size:12px;fill:#374151}.jp-bar{stroke:#111827;stroke-width:1.1}.jp-ul{stroke:#111827;stroke-width:1.15;stroke-linecap:square}.jp-tie{fill:none;stroke:#111827;stroke-width:1}</style></defs>`,
    ];
    if (pageNo === 1) {
      parts.push(`<text x="${f1(pageW / 2)}" y="72" text-anchor="middle" font-size="24" font-weight="700" fill="#111827">${escXML(w.title || 'Untitled')}</text>`);
      if ((w.author || '').trim() !== '') {
        parts.push(`<text x="${f1(pageW - marginR)}" y="96" text-anchor="end" class="jp-meta">${escXML(w.author)}</text>`);
      }
      const tempoGlyph = seg.tempoUnit === 'dotted-quarter' ? '♩.' : '♩';
      const tempoDisp = seg.displayTempo && seg.displayTempo > 0 ? seg.displayTempo : seg.tempo;
      const tempoRounded = Math.round(tempoDisp * 10) / 10;
      const tempoStr = Number.isInteger(tempoRounded) ? String(tempoRounded) : tempoRounded.toFixed(1);
      parts.push(`<text x="${f1(marginL)}" y="98" class="jp-meta" font-weight="600">${escXML(keyLabel(seg.fifths, seg.isMinor))}   ${seg.beats}/${seg.beatType}   ${tempoGlyph}=${tempoStr}</text>`);
      y = 122.0;
    } else {
      parts.push(`<text x="${f1(pageW / 2)}" y="34" text-anchor="middle" font-size="11" fill="#6b7280">${escXML(w.title || 'Untitled')}</text>`);
      y = marginTop + 14;
    }
  };

  const finishPage = () => {
    parts.push(`<text x="${f1(pageW / 2)}" y="${f1(pageH - 22)}" text-anchor="middle" font-size="10.5" fill="#6b7280">— ${pageNo} —</text></svg>`);
    pages.push(parts.join(''));
  };

  interface MeasureSpan {
    startCol: number;
    endCol: number;
    mcols: number;
    beats: number;
    beatType: number;
    showTimeSig: boolean;
    showKeySig: boolean;
    keyText: string;
  }
  const spans: MeasureSpan[] = [];
  {
    let curCol = workSegs[0].startCol;
    let si = 0;
    let prevB = workSegs[0].beats;
    let prevBT = workSegs[0].beatType;
    let prevF = workSegs[0].fifths;
    let prevMin = workSegs[0].isMinor;
    for (let m = 0; m < totalMeasures; m++) {
      while (si + 1 < workSegs.length && workSegs[si + 1].measureBase <= m) {
        si++;
        if (workSegs[si].startCol > curCol && workSegs[si].beats !== prevB || workSegs[si].beatType !== prevBT) {
          if (workSegs[si].startCol > curCol && (workSegs[si].beats !== prevB || workSegs[si].beatType !== prevBT)) {
            curCol = workSegs[si].startCol;
          }
        }
      }
      const curSeg = workSegs[si];
      const mc = curSeg.mcols > 0 ? curSeg.mcols : 16;
      let endC = curCol + mc;
      if (
        si + 1 < workSegs.length &&
        workSegs[si + 1].measureBase === m + 1 &&
        (workSegs[si + 1].beats !== curSeg.beats || workSegs[si + 1].beatType !== curSeg.beatType) &&
        workSegs[si + 1].startCol > curCol &&
        workSegs[si + 1].startCol < endC
      ) {
        endC = workSegs[si + 1].startCol;
      }
      const changed = m > 0 && (curSeg.beats !== prevB || curSeg.beatType !== prevBT);
      const keyChanged = m > 0 && (curSeg.fifths !== prevF || curSeg.isMinor !== prevMin);
      spans.push({
        startCol: curCol,
        endCol: endC,
        mcols: endC - curCol,
        beats: curSeg.beats,
        beatType: curSeg.beatType,
        showTimeSig: changed,
        showKeySig: keyChanged,
        keyText: keyLabel(curSeg.fifths, curSeg.isMinor),
      });
      prevB = curSeg.beats;
      prevBT = curSeg.beatType;
      prevF = curSeg.fifths;
      prevMin = curSeg.isMinor;
      curCol = endC;
    }
  }

  startPage();
  let refSysCols = mpr * 16;
  if (spans.length > 0) {
    const lim = Math.min(mpr, spans.length);
    let sumFirst = 0;
    for (let i = 0; i < lim; i++) sumFirst += spans[i].mcols;
    if (sumFirst > 0 && lim === mpr) refSysCols = sumFirst;
    else if (seg.mcols > 0) refSysCols = mpr * seg.mcols;
  }

  for (let mStart = 0; mStart < totalMeasures; mStart += mpr) {
    if (y + sysH > pageH - marginBot) {
      finishPage();
      startPage();
    }
    const mEnd = Math.min(totalMeasures, mStart + mpr);
    const cLo = spans[mStart].startCol;
    const cHi = spans[mEnd - 1].endCol;
    const nColsInSys = Math.max(1, cHi - cLo);
    let colW = contentW / nColsInSys;
    if (mEnd - mStart < mpr && mStart > 0) {
      const baseW = contentW / refSysCols;
      if (colW > baseW * 1.25) colW = baseW * 1.25;
    }
    const sysX = marginL + labelW;
    const sysW = colW * nColsInSys;

    parts.push(`<text x="${f1(sysX - 8)}" y="${f1(y + 13)}" text-anchor="end" font-size="9.5" fill="#6b7280">${mStart + 1}</text>`);

    let staffBaseY = y + 12;
    if (showChords) {
      for (const ch of doc.chords ?? []) {
        if (ch.work !== workIdx || ch.isNone || ch.col < cLo || ch.col >= cHi) continue;
        const cx = sysX + (ch.col - cLo) * colW + 4;
        parts.push(`<text x="${f1(cx)}" y="${f1(y + 13)}" class="jp-chd">${escXML(ch.raw)}</text>`);
        if (showFretboards) {
          const fb = renderMiniFretboard(ch.raw, cx, y + 21);
          if (fb) parts.push(fb);
        }
      }
      staffBaseY += chordRowH;
    }

    if (voices.length > 1) {
      const topY = staffBaseY + 6;
      const botY = staffBaseY + (voices.length - 1) * staffH + 26;
      parts.push(`<line x1="${f1(sysX - 4)}" y1="${f1(topY)}" x2="${f1(sysX - 4)}" y2="${f1(botY)}" stroke="#111827" stroke-width="2"/>`);
    }

    for (let vi = 0; vi < voices.length; vi++) {
      const v = voices[vi];
      const vy = staffBaseY + vi * staffH;
      const noteY = vy + 22;
      const rawLbl = v.nameZh || v.nameEn || v.id || '';
      const lbl = Array.from(rawLbl).slice(0, 6).join('');
      parts.push(`<text x="${f1(sysX - 9)}" y="${f1(noteY - 1)}" text-anchor="end" font-size="10.5" fill="#374151">${escXML(lbl)}</text>`);

      for (let m = mStart; m <= mEnd; m++) {
        const bCol = m < mEnd ? spans[m].startCol : spans[mEnd - 1].endCol;
        const bx = sysX + (bCol - cLo) * colW;
        if (m === totalMeasures) {
          parts.push(`<line x1="${f1(bx - 3.5)}" y1="${f1(vy + 7)}" x2="${f1(bx - 3.5)}" y2="${f1(vy + 27)}" stroke="#111827" stroke-width="1"/>`);
          parts.push(`<line x1="${f1(bx)}" y1="${f1(vy + 7)}" x2="${f1(bx)}" y2="${f1(vy + 27)}" stroke="#111827" stroke-width="2.6"/>`);
        } else {
          parts.push(`<line x1="${f1(bx)}" y1="${f1(vy + 7)}" x2="${f1(bx)}" y2="${f1(vy + 27)}" class="jp-bar"/>`);
        }
        if (m < mEnd && vi === 0) {
          let badgeX = bx + 1.5;
          if (spans[m].showTimeSig) {
            parts.push(`<rect x="${f1(badgeX)}" y="${f1(vy - 7.5)}" width="21" height="12" rx="2.5" fill="#eef2ff" stroke="#6366f1" stroke-width="0.6"/>`);
            parts.push(`<text x="${f1(badgeX + 10.5)}" y="${f1(vy + 1.5)}" text-anchor="middle" font-size="8" font-weight="700" fill="#4338ca">${spans[m].beats}/${spans[m].beatType}</text>`);
            badgeX += 23;
          }
          if (spans[m].showKeySig) {
            const kw = Math.max(24, spans[m].keyText.length * 6.5 + 6);
            parts.push(`<rect x="${f1(badgeX)}" y="${f1(vy - 7.5)}" width="${f1(kw)}" height="12" rx="2.5" fill="#ecfdf5" stroke="#10b981" stroke-width="0.6"/>`);
            parts.push(`<text x="${f1(badgeX + kw / 2)}" y="${f1(vy + 1.5)}" text-anchor="middle" font-size="8" font-weight="700" fill="#047857">${escXML(spans[m].keyText)}</text>`);
          }
        }
      }

      const uls: { x1: number; x2: number; lines: number; measure: number; beat: number; grpId: number }[] = [];
      const tupletMap = new Map<number, { tmActual: number; count: number; x1: number; x2: number; topY: number }>();
      const tupletOrder: number[] = [];

      for (const sp of voiceSpans[vi]) {
        const nt = sp.nt;
        if (nt.isChord || sp.startColF >= cHi - 1e-6 || sp.endColF <= cLo + 1e-6) continue;
        const visStartF = Math.max(sp.startColF, cLo);
        const visEndF = Math.min(sp.endColF, cHi);
        const visDurF = visEndF - visStartF;
        if (visDurF <= 1e-6) continue;

        const isFracGrp = nt.grpId > 0 && (nt.tmActual > 0 || nt.durDen > 1);
        const nx = isFracGrp
          ? sysX + (visStartF - cLo) * colW + (visDurF * colW) * 0.5
          : sysX + (visStartF - cLo) * colW + Math.max(4, colW * 0.42);

        const curSeg = activeSegAtCol(workSegs, nt.col);
        const curRootSI = keyRootStepIdx(curSeg.fifths);

        let dig = '0';
        let octDiff = 0;
        let accStr = '';
        if (nt.tieStop) dig = '—';
        else if (!nt.isRest) {
          const si = stepIdx(nt.step);
          const solm = (((si - curRootSI) % 7) + 7) % 7 + 1;
          dig = String(solm);
          octDiff = si < curRootSI ? nt.octave - 5 : nt.octave - 4;
          if (nt.step.length > 0) {
            const diatAl = keyRootAlter(curSeg.fifths, nt.step);
            const delta = nt.degree === 0 ? nt.alter : nt.alter - diatAl;
            if (delta >= 2) accStr = '𝄪';
            else if (delta === 1) accStr = '♯';
            else if (delta === -1) accStr = '♭';
            else if (delta <= -2) accStr = '𝄫';
          }
        }

        const srcColAttr = typeof nt.srcCol === 'number' && nt.srcCol >= 0 ? nt.srcCol : nt.col;
        parts.push(`<g class="jp-note" data-line="${v.line}" data-col="${nt.col}" data-end-col="${nt.col + Math.max(1, nt.dur)}" data-src-col="${srcColAttr}" data-voice="${v.index}">`);
        if (accStr !== '') {
          const accOff = isFracGrp ? 6.2 : 7.6;
          parts.push(`<text x="${f1(nx - accOff)}" y="${f1(noteY - 6.2)}" text-anchor="middle" font-size="8" fill="#111827">${accStr}</text>`);
        }
        // v1.5.0 Grace notes (small superscript digits before/after main note; convert absolute degree=300 to movable-do)
        if (nt.graces && nt.graces.length > 0 && sp.startColF >= cLo - 1e-6) {
          const isPost = nt.graceKind === 'after';
          const gStr = nt.graces.map((g) => {
            const gStep = g.step || 'C';
            const gSI = stepIdx(gStep);
            const mDeg = g.degree >= 1 && g.degree <= 8 ? g.degree : (((gSI - curRootSI) % 7) + 7) % 7 + 1;
            const gDef = keyRootAlter(curSeg.fifths, gStep);
            const diff = g.step ? (g.alter ?? 0) - gDef : 0;
            const gAcc = diff === 1 ? '♯' : diff === -1 ? '♭' : diff >= 2 ? '𝄪' : diff <= -2 ? '𝄫' : '';
            return `${gAcc}${mDeg}`;
          }).join('');
          const gx = isPost ? nx + 10.5 : nx - 11.5;
          parts.push(`<text x="${f1(gx)}" y="${f1(noteY - 7.5)}" text-anchor="middle" font-size="8.5" class="jp-num">${escXML(gStr)}</text>`);
          if (nt.graceKind === 'acciaccatura') {
            parts.push(`<line x1="${f1(gx - 4)}" y1="${f1(noteY - 6.5)}" x2="${f1(gx + 4)}" y2="${f1(noteY - 12.5)}" stroke="#111827" stroke-width="0.8"/>`);
          }
        }
        parts.push(`<text x="${f1(nx)}" y="${f1(noteY)}" text-anchor="middle" font-size="14.5" class="jp-num">${dig}</text>`);

        let qRatio = visDurF / 4.0;
        if (nt.durNum > 0 && nt.durDen > 0 && (nt.tmActual > 0 || nt.durDen > 1)) {
          qRatio = nt.durNum / (60.0 * nt.durDen);
        }
        const qWritten = nt.tmActual > 0 && nt.tmNormal > 0 ? (qRatio * nt.tmActual) / nt.tmNormal : qRatio;
        let nUL = 0;
        let hasDot = false;
        if (qWritten <= 0.16) nUL = 3;
        else if (qWritten <= 0.30) nUL = 2;
        else if (qWritten <= 0.42) { nUL = 2; hasDot = true; }
        else if (qWritten <= 0.60) nUL = 1;
        else if (qWritten <= 0.85) { nUL = 1; hasDot = true; }
        else if (Math.abs(qWritten - 1.5) < 0.08) hasDot = true;

        if (hasDot) {
          parts.push(`<circle cx="${f1(nx + 7.5)}" cy="${f1(noteY - 4)}" r="1.4" fill="#111827"/>`);
        }
        if (nUL > 0) {
          const halfW = isFracGrp ? Math.min(5.2, Math.max(3.2, visDurF * colW * 0.42)) : 5.2;
          let measIdx = mStart;
          for (let m = mStart; m < mEnd; m++) {
            if (visStartF + 1e-6 >= spans[m].startCol && visStartF + 1e-6 < spans[m].endCol) {
              measIdx = m;
              break;
            }
          }
          const mSpan = spans[measIdx];
          const beatCols = mSpan.beatType === 8 && mSpan.beats >= 3 && mSpan.beats % 3 === 0 ? 6 : 4;
          const beatInMeas = Math.max(0, Math.floor((visStartF - mSpan.startCol + 1e-6) / beatCols));
          uls.push({ x1: nx - halfW, x2: nx + halfW, lines: nUL, measure: measIdx, beat: beatInMeas, grpId: nt.grpId });
        }
        if (!nt.isRest && !isFracGrp && visDurF >= 7.9) {
          const visDurI = Math.round(visDurF);
          const nDash = Math.abs(qWritten - 1.5) < 0.08 ? 0 : Math.floor(visDurI / 4) - 1;
          for (let d = 1; d <= nDash; d++) {
            const dx = sysX + (visStartF - cLo + d * 4) * colW + colW * 0.42;
            if (dx < sysX + sysW - 4) {
              parts.push(`<text x="${f1(dx)}" y="${f1(noteY - 1)}" text-anchor="middle" font-size="14" class="jp-num">-</text>`);
            }
          }
        }
        let highDots = 0;
        for (let d = 0; d < octDiff && d < 3; d++) {
          parts.push(`<circle cx="${f1(nx)}" cy="${f1(noteY - 14 - d * 4)}" r="1.35" fill="#111827"/>`);
          highDots = d + 1;
        }
        const lowBase = noteY + 5 + nUL * 3.4;
        for (let d = 0; d < -octDiff && d < 3; d++) {
          parts.push(`<circle cx="${f1(nx)}" cy="${f1(lowBase + d * 4)}" r="1.35" fill="#111827"/>`);
        }
        if (nt.grpId > 0 && nt.tmActual > 0) {
          const noteTopY = highDots > 0 ? noteY - 14 - (highDots - 1) * 4 - 4.5 : noteY - 14.5;
          const halfBrk = Math.min(5.5, Math.max(3.5, visDurF * colW * 0.4));
          const bx1 = nx - halfBrk;
          const bx2 = nx + halfBrk;
          const existing = tupletMap.get(nt.grpId);
          if (existing) {
            if (bx1 < existing.x1) existing.x1 = bx1;
            if (bx2 > existing.x2) existing.x2 = bx2;
            if (noteTopY < existing.topY) existing.topY = noteTopY;
            existing.count += 1;
          } else {
            tupletMap.set(nt.grpId, { tmActual: nt.tmActual, count: 1, x1: bx1, x2: bx2, topY: noteTopY });
            tupletOrder.push(nt.grpId);
          }
        }
        if (nt.tieStart) {
          let tx2 = Math.min(sysX + sysW, sysX + (visEndF - cLo) * colW);
          if (tx2 <= nx + 4) tx2 = Math.min(sysX + sysW, nx + visDurF * colW);
          parts.push(`<path d="M ${f1(nx + 3)} ${f1(noteY - 12)} Q ${f1((nx + tx2) / 2)} ${f1(noteY - 19)} ${f1(tx2 - 2)} ${f1(noteY - 12)}" class="jp-tie"/>`);
        }
        // v1.5.0 Ornaments & articulations above note
        if (nt.ornaments && nt.ornaments.length > 0 && sp.startColF >= cLo - 1e-6) {
          const ornMap: Record<string, string> = {
            trill: nt.trillAlter === 2 ? 'tr♮' : nt.trillAlter && nt.trillAlter > 0 ? 'tr♯' : nt.trillAlter && nt.trillAlter < 0 ? 'tr♭' : 'tr',
            mordent: '∿',
            'inverted-mordent': '∿̵',
            turn: '∽',
            'inverted-turn': '∽̵',
            arpeggio: '𝆃',
            'arpeggio-up': '𝆃',
            'arpeggio-down': '↓𝆃',
            glissando: '〰',
            staccato: '▼',
            tenuto: '—',
            accent: '>',
            marcato: '^',
          };
          const ornText = nt.ornaments.map((o) => ornMap[o] || '').filter(Boolean).join(' ');
          if (ornText) {
            const oy = noteY - 16 - highDots * 4;
            parts.push(`<text x="${f1(nx)}" y="${f1(oy)}" text-anchor="middle" class="jp-orn">${escXML(ornText)}</text>`);
          }
        }
        if (showLyrics && sp.startColF >= cLo - 1e-6) {
          const lyr = nt.lyric !== null && nt.lyric !== undefined ? nt.lyric : nt.tieLyric ? '—' : '';
          if (lyr !== '') {
            const rubyY = noteY + 21;
            const lyrY = hasAnyRuby ? noteY + 32 : noteY + 25;
            if (nt.lyricRuby) {
              parts.push(`<text x="${f1(nx)}" y="${f1(rubyY)}" text-anchor="middle" class="jp-ruby">${escXML(nt.lyricRuby)}</text>`);
            }
            parts.push(`<text x="${f1(nx)}" y="${f1(lyrY)}" text-anchor="middle" class="jp-lyr">${escXML(lyr)}</text>`);
          }
        }
        parts.push('</g>');
      }

      for (const gid of tupletOrder) {
        const tb = tupletMap.get(gid)!;
        if (tb.x2 - tb.x1 < 6) continue;
        const by = tb.topY - 3.0;
        const mid = (tb.x1 + tb.x2) * 0.5;
        const gap = 6.0;
        let pathD = `M ${f1(tb.x1)} ${f1(by + 3.2)} L ${f1(tb.x1)} ${f1(by)}`;
        if (mid - gap > tb.x1 + 1.5) pathD += ` L ${f1(mid - gap)} ${f1(by)}`;
        if (tb.x2 - 1.5 > mid + gap) pathD += ` M ${f1(mid + gap)} ${f1(by)} L ${f1(tb.x2)} ${f1(by)}`;
        else pathD += ` M ${f1(tb.x2)} ${f1(by)}`;
        pathD += ` L ${f1(tb.x2)} ${f1(by + 3.2)}`;
        const dispNum = tb.count > tb.tmActual && tb.count % tb.tmActual === 0 ? tb.count : tb.tmActual;
        parts.push(`<path d="${pathD}" fill="none" stroke="#374151" stroke-width="0.9"/>`);
        parts.push(`<text x="${f1(mid)}" y="${f1(by + 2.8)}" text-anchor="middle" font-size="8.5" font-weight="700" font-style="italic" fill="#374151">${dispNum}</text>`);
      }

      for (let lvl = 1; lvl <= 3; lvl++) {
        const ly = noteY + 3.2 + (lvl - 1) * 3.2;
        let i = 0;
        while (i < uls.length) {
          if (uls[i].lines < lvl) { i++; continue; }
          let j = i;
          while (
            j + 1 < uls.length &&
            uls[j + 1].lines >= lvl &&
            uls[j + 1].measure === uls[i].measure &&
            ((uls[i].grpId > 0 && uls[j + 1].grpId === uls[i].grpId) ||
              (uls[i].grpId === 0 && uls[j + 1].grpId === 0 && uls[j + 1].beat === uls[i].beat))
          ) {
            j++;
          }
          parts.push(`<line x1="${f1(uls[i].x1)}" y1="${f1(ly)}" x2="${f1(uls[j].x2)}" y2="${f1(ly)}" class="jp-ul"/>`);
          i = j + 1;
        }
      }
    }
    y += sysH;
  }
  finishPage();

  const html =
    `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>${escXML(w.title || 'Untitled')}</title>` +
    `<style>@page{size:A4 portrait;margin:0}body{margin:0;background:#e5e7eb;display:flex;flex-direction:column;align-items:center;gap:16px;padding:16px}.page{box-shadow:0 4px 18px rgba(0,0,0,.15);background:#fff;line-height:0}@media print{body{background:#fff;padding:0;gap:0}.page{box-shadow:none;page-break-after:always}.page:last-child{page-break-after:auto}}</style>` +
    `</head><body>${pages.map((pg) => `<div class="page">${pg}</div>`).join('')}</body></html>`;

  return { pages, html };
}
