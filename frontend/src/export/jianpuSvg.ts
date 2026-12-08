/**
 * Pure TypeScript A4 vector Jianpu (简谱) SVG engraver.
 * Exact parity port of `internal/jianpu/engraver.go` including per-measure dynamic widths
 * and inline stacked mid-score time-signature badges (e.g. `>7/8<`).
 */
import type { AstResponse, AstTimeSeg, AstVoice } from '../api/types';

export interface JianpuOptions {
  workIdx?: number;
  voiceIndices?: number[];
  measuresPerRow?: number;
  showChords?: boolean;
  showLyrics?: boolean;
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

export function renderJianpuSVG(doc: AstResponse, opts: JianpuOptions = {}): JianpuResult {
  const workIdx = opts.workIdx ?? 0;
  const mpr = opts.measuresPerRow && opts.measuresPerRow > 0 ? opts.measuresPerRow : 4;
  const showChords = opts.showChords !== false;
  const showLyrics = opts.showLyrics !== false;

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

  for (const v of voices) {
    v.notes.sort((a, b) => {
      if (a.col !== b.col) return a.col - b.col;
      if (a.isChord !== b.isChord) return a.isChord ? 1 : -1;
      return 0;
    });
  }

  const totalMeasures = Math.max(1, w.maxMeasure || 1);
  const pageW = 794.0;
  const pageH = 1123.0;
  const marginL = 52.0;
  const marginR = 38.0;
  const marginTop = 44.0;
  const marginBot = 46.0;
  const labelW = 58.0;
  const staffH = 56.0;
  const chordRowH = 18.0;
  const sysGap = 26.0;

  const contentW = pageW - marginL - marginR - labelW;
  const sysH = voices.length * staffH + sysGap + (showChords ? chordRowH : 0);
  const rootSI = keyRootStepIdx(seg.fifths);

  const pages: string[] = [];
  let parts: string[] = [];
  let pageNo = 0;
  let y = 0;

  const startPage = () => {
    pageNo++;
    parts = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${pageW.toFixed(0)} ${pageH.toFixed(0)}" width="210mm" height="297mm" style="background:#ffffff;font-family:'Noto Sans SC','Microsoft YaHei','PingFang SC',sans-serif">`,
      `<defs><style>.jp-num{font-family:'JetBrains Mono','Consolas','Noto Sans SC',monospace;font-weight:600;fill:#111827}.jp-lyr{font-size:11px;fill:#1f2937}.jp-chd{font-family:'Inter','Segoe UI',sans-serif;font-size:10.5px;font-weight:700;fill:#374151}.jp-meta{font-size:12px;fill:#374151}.jp-bar{stroke:#111827;stroke-width:1.1}.jp-ul{stroke:#111827;stroke-width:1.15;stroke-linecap:square}.jp-tie{fill:none;stroke:#111827;stroke-width:1}</style></defs>`,
    ];
    if (pageNo === 1) {
      parts.push(`<text x="${f1(pageW / 2)}" y="72" text-anchor="middle" font-size="24" font-weight="700" fill="#111827">${escXML(w.title || 'Untitled')}</text>`);
      if ((w.author || '').trim() !== '') {
        parts.push(`<text x="${f1(pageW - marginR)}" y="96" text-anchor="end" class="jp-meta">${escXML(w.author)}</text>`);
      }
      parts.push(`<text x="${f1(marginL)}" y="98" class="jp-meta" font-weight="600">${escXML(keyLabel(seg.fifths, seg.isMinor))}   ${seg.beats}/${seg.beatType}   ♩=${Math.round(seg.tempo)}</text>`);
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
  }
  const spans: MeasureSpan[] = [];
  {
    let curCol = workSegs[0].startCol;
    let si = 0;
    let prevB = workSegs[0].beats;
    let prevBT = workSegs[0].beatType;
    for (let m = 0; m < totalMeasures; m++) {
      while (si + 1 < workSegs.length && workSegs[si + 1].measureBase <= m) {
        si++;
        if (workSegs[si].startCol > curCol) curCol = workSegs[si].startCol;
      }
      const curSeg = workSegs[si];
      const mc = curSeg.mcols > 0 ? curSeg.mcols : 16;
      let endC = curCol + mc;
      if (
        si + 1 < workSegs.length &&
        workSegs[si + 1].measureBase === m + 1 &&
        workSegs[si + 1].startCol > curCol &&
        workSegs[si + 1].startCol < endC
      ) {
        endC = workSegs[si + 1].startCol;
      }
      const changed = m > 0 && (curSeg.beats !== prevB || curSeg.beatType !== prevBT);
      spans.push({
        startCol: curCol,
        endCol: endC,
        mcols: endC - curCol,
        beats: curSeg.beats,
        beatType: curSeg.beatType,
        showTimeSig: changed,
      });
      prevB = curSeg.beats;
      prevBT = curSeg.beatType;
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

    parts.push(`<text x="${f1(sysX + 2)}" y="${f1(y + 9)}" font-size="9.5" fill="#6b7280">${mStart + 1}</text>`);

    let staffBaseY = y + 12;
    if (showChords) {
      for (const ch of doc.chords ?? []) {
        if (ch.work !== workIdx || ch.isNone || ch.col < cLo || ch.col >= cHi) continue;
        const cx = sysX + (ch.col - cLo) * colW + 4;
        parts.push(`<text x="${f1(cx)}" y="${f1(y + 13)}" class="jp-chd">${escXML(ch.raw)}</text>`);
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
        if (m < mEnd && spans[m].showTimeSig && vi === 0) {
          parts.push(`<rect x="${f1(bx + 1.5)}" y="${f1(vy - 7.5)}" width="21" height="12" rx="2.5" fill="#eef2ff" stroke="#6366f1" stroke-width="0.6"/>`);
          parts.push(`<text x="${f1(bx + 12)}" y="${f1(vy + 1.5)}" text-anchor="middle" font-size="8" font-weight="700" fill="#4338ca">${spans[m].beats}/${spans[m].beatType}</text>`);
        }
      }

      const uls: { x1: number; x2: number; lines: number; beat: number }[] = [];
      for (const nt of v.notes) {
        if (nt.isChord || nt.col >= cHi || nt.col + nt.dur <= cLo) continue;
        let visCol = nt.col;
        let visDur = nt.dur;
        if (visCol < cLo) {
          visDur -= cLo - visCol;
          visCol = cLo;
        }
        if (visCol + visDur > cHi) visDur = cHi - visCol;
        if (visDur <= 0) continue;

        const nx = sysX + (visCol - cLo) * colW + Math.max(4, colW * 0.42);
        let dig = '0';
        let octDiff = 0;
        let accStr = '';
        if (!nt.isRest) {
          const si = stepIdx(nt.step);
          const solm = (((si - rootSI) % 7) + 7) % 7 + 1;
          dig = String(solm);
          octDiff = si < rootSI ? nt.octave - 5 : nt.octave - 4;
          if (nt.step.length > 0) {
            const diatAl = keyRootAlter(seg.fifths, nt.step);
            if (nt.alter !== diatAl) {
              if (nt.alter === 2) accStr = '𝄪';
              else if (nt.alter === 1) accStr = '♯';
              else if (nt.alter === 0) accStr = '♮';
              else if (nt.alter === -1) accStr = '♭';
              else if (nt.alter === -2) accStr = '𝄫';
            }
          }
        }

        if (accStr !== '') {
          parts.push(`<text x="${f1(nx - 9.5)}" y="${f1(noteY - 5)}" font-size="8.5" fill="#111827">${accStr}</text>`);
        }
        parts.push(`<text x="${f1(nx)}" y="${f1(noteY)}" text-anchor="middle" font-size="14.5" class="jp-num">${dig}</text>`);

        let qRatio = visDur / 4.0;
        if (nt.durNum > 0 && nt.durDen > 0 && nt.tmActual > 0) {
          qRatio = nt.durNum / (60.0 * nt.durDen);
        }
        let nUL = 0;
        let hasDot = false;
        if (qRatio <= 0.16) nUL = 3;
        else if (qRatio <= 0.30) nUL = 2;
        else if (qRatio <= 0.42) { nUL = 2; hasDot = true; }
        else if (qRatio <= 0.60) nUL = 1;
        else if (qRatio <= 0.85) { nUL = 1; hasDot = true; }
        else if (Math.abs(qRatio - 1.5) < 0.08) hasDot = true;

        if (hasDot) {
          parts.push(`<circle cx="${f1(nx + 7.5)}" cy="${f1(noteY - 4)}" r="1.4" fill="#111827"/>`);
        }
        if (nUL > 0) {
          uls.push({ x1: nx - 5.2, x2: nx + 5.2, lines: nUL, beat: Math.floor((visCol - cLo) / 4) });
        }
        if (!nt.isRest && visDur >= 8) {
          const nDash = Math.abs(qRatio - 1.5) < 0.08 ? 0 : Math.floor(visDur / 4) - 1;
          for (let d = 1; d <= nDash; d++) {
            const dx = sysX + (visCol - cLo + d * 4) * colW + colW * 0.42;
            if (dx < sysX + sysW - 4) {
              parts.push(`<text x="${f1(dx)}" y="${f1(noteY - 1)}" text-anchor="middle" font-size="14" class="jp-num">-</text>`);
            }
          }
        }
        for (let d = 0; d < octDiff && d < 3; d++) {
          parts.push(`<circle cx="${f1(nx)}" cy="${f1(noteY - 14 - d * 4)}" r="1.35" fill="#111827"/>`);
        }
        const lowBase = noteY + 5 + nUL * 3.4;
        for (let d = 0; d < -octDiff && d < 3; d++) {
          parts.push(`<circle cx="${f1(nx)}" cy="${f1(lowBase + d * 4)}" r="1.35" fill="#111827"/>`);
        }
        if (nt.tmActual > 0 && (nt.tupletPos === 1 || nt.tupletPos === 3)) {
          parts.push(`<text x="${f1(nx + 4)}" y="${f1(noteY - 16)}" font-size="8.5" font-style="italic" fill="#374151">${nt.tmActual}</text>`);
        }
        if (nt.tieStart) {
          const tx2 = Math.min(sysX + sysW, nx + visDur * colW);
          parts.push(`<path d="M ${f1(nx + 3)} ${f1(noteY - 12)} Q ${f1((nx + tx2) / 2)} ${f1(noteY - 19)} ${f1(tx2 - 2)} ${f1(noteY - 12)}" class="jp-tie"/>`);
        }
        if (showLyrics && nt.col >= cLo) {
          const lyr = nt.lyric !== null && nt.lyric !== undefined ? nt.lyric : nt.tieLyric ? '—' : '';
          if (lyr !== '') {
            parts.push(`<text x="${f1(nx)}" y="${f1(noteY + 25)}" text-anchor="middle" class="jp-lyr">${escXML(lyr)}</text>`);
          }
        }
      }

      for (let lvl = 1; lvl <= 3; lvl++) {
        const ly = noteY + 3.2 + (lvl - 1) * 3.2;
        let i = 0;
        while (i < uls.length) {
          if (uls[i].lines < lvl) { i++; continue; }
          let j = i;
          while (j + 1 < uls.length && uls[j + 1].lines >= lvl && uls[j + 1].beat === uls[i].beat) j++;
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
