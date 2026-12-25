/**
 * Music-theory & vocal singability score auditor (TS twin of MCP `tymp_audit_score`).
 * Checks:
 *  1. Vocal & instrument comfortable range bounds
 *  2. Continuous vocal phrases exceeding 8.0 seconds without breath rest
 *  3. Extreme vocal leaps (> 12 semitones without intervening rest)
 *  4. Core AST diagnostics
 *  5. Optional Cantonese 0243 tone-melody alignment conflicts
 */
import type { AstResponse, AstVoice, LyricPronunciation } from '../api/types';
import { buildTimeline } from '../audio/AudioEngine';
import { colToMeasureBeat } from './beatNavigation';
import { getLoadedCantoneseLintTable, lintCantoneseScore } from './cantoneseToneLint';

export interface ScoreAuditIssue {
  severity: 'error' | 'warning' | 'info';
  category: 'range' | 'breath' | 'leap' | 'syntax' | 'cantonese';
  voice: string;
  line: number;
  col: number;
  measure: number;
  message: string;
  suggestion: string;
}

export interface ScoreAuditReport {
  issueCount: number;
  errorCount: number;
  warningCount: number;
  issues: ScoreAuditIssue[];
  summary: string;
}

function voiceRangeBounds(v: AstVoice): [number, number] {
  // AST `program` follows 1-based General MIDI numbering (core/instruments.h: 1..128)
  if (v.isMelody || v.isHarmony || (v.program >= 53 && v.program <= 55)) {
    return [48, 84]; // C3..C6 practical vocal range
  }
  if (v.program >= 33 && v.program <= 40) {
    return [28, 67]; // Bass E1..G4
  }
  if (v.program >= 25 && v.program <= 32) {
    return [40, 88]; // Guitar E2..E6
  }
  if (v.program === 41) return [55, 100]; // Violin G3..E7
  if (v.program === 43) return [36, 76]; // Cello C2..E5
  return [21, 108]; // Piano / general pitched range A0..C8
}

export function auditScoreTheory(
  ast: AstResponse | null,
  options?: {
    checkCantonese?: boolean;
    pronunciations?: readonly LyricPronunciation[];
  }
): ScoreAuditReport {
  if (!ast) {
    return { issueCount: 0, errorCount: 0, warningCount: 0, issues: [], summary: '无已解析乐谱' };
  }
  const issues: ScoreAuditIssue[] = [];

  for (const d of ast.diagnostics ?? []) {
    issues.push({
      severity: d.severity === 'error' ? 'error' : d.severity === 'warning' ? 'warning' : 'info',
      category: 'syntax',
      voice: '-',
      line: d.line,
      col: d.col,
      measure: colToMeasureBeat(ast, 0, d.col).measure,
      message: `[${d.code}] ${d.message}`,
      suggestion: '请修复语法或拍长诊断后再导出',
    });
  }

  for (const v of ast.voices ?? []) {
    if (v.kind !== 0 || !v.notes?.length) continue;
    const vName = v.nameZh || v.nameEn || v.id;
    const isVocal = v.isMelody || v.isHarmony || v.lyricLines.length > 0;
    const [lo, hi] = voiceRangeBounds(v);
    const tl = buildTimeline(ast, v.workIdx);

    const pitched = [...v.notes].filter((n) => !n.isRest && n.midi > 0 && !n.tieStop).sort((a, b) => a.col - b.col);
    let phraseStartSec = -1;
    let lastEndSec = -1;
    let prevMidi = -1;
    let reportedLongPhrase = false;

    for (const n of pitched) {
      const startSec = tl.colToSec(n.col);
      const endSec = tl.colToSec(n.col + Math.max(1, n.dur));
      const mb = colToMeasureBeat(ast, v.workIdx, n.col);

      // 1. Range check
      if (n.midi < lo || n.midi > hi) {
        issues.push({
          severity: 'warning',
          category: 'range',
          voice: vName,
          line: v.line,
          col: n.col,
          measure: mb.measure,
          message: `声部「${vName}」第 ${mb.measure} 小节音高 MIDI ${n.midi} 超出舒适音域 [${lo}..${hi}]`,
          suggestion: n.midi > hi ? '建议下移八度或降低调性' : '建议上移八度或交给低音声部',
        });
      }

      // 2. Breath gap check (> 8.0s continuous singing)
      if (isVocal) {
        const gapSec = lastEndSec >= 0 ? startSec - lastEndSec : 99;
        if (gapSec >= 0.25) {
          phraseStartSec = startSec;
          reportedLongPhrase = false;
        }
        if (phraseStartSec >= 0 && !reportedLongPhrase && endSec - phraseStartSec > 8.0) {
          reportedLongPhrase = true;
          issues.push({
            severity: 'warning',
            category: 'breath',
            voice: vName,
            line: v.line,
            col: n.col,
            measure: mb.measure,
            message: `人声「${vName}」在第 ${mb.measure} 小节连续演唱已超过 ${(endSec - phraseStartSec).toFixed(1)} 秒无换气口`,
            suggestion: '建议在乐句间插入 ≥0.25s 休止（0）作为自然换气点',
          });
        }
        if (gapSec < 0.25 && prevMidi > 0 && Math.abs(n.midi - prevMidi) > 12) {
          // 3. Extreme vocal leap (> 12 semitones without breath)
          issues.push({
            severity: 'warning',
            category: 'leap',
            voice: vName,
            line: v.line,
            col: n.col,
            measure: mb.measure,
            message: `人声「${vName}」第 ${mb.measure} 小节出现超八度大跳 (${n.midi - prevMidi > 0 ? '+' : ''}${n.midi - prevMidi} 半音)`,
            suggestion: '连续大跳不利于人声演唱，建议加入过渡音或调整八度',
          });
        }
        lastEndSec = Math.max(lastEndSec, endSec);
        prevMidi = n.midi;
      }
    }
  }

  if (options?.checkCantonese) {
    const tbl = getLoadedCantoneseLintTable();
    const yue = lintCantoneseScore(ast, tbl, { pronunciations: options.pronunciations });
    for (const y of yue) {
      issues.push({
        severity: y.severity,
        category: 'cantonese',
        voice: y.voiceName,
        line: y.line,
        col: y.col,
        measure: y.measure,
        message: y.message,
        suggestion: y.suggestion,
      });
    }
  }

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;
  const summary =
    issues.length === 0
      ? '乐理与演唱性自检全部通过（0 错误，0 警告）'
      : `发现 ${issues.length} 项建议（${errorCount} 错误 · ${warningCount} 警告）`;

  return { issueCount: issues.length, errorCount, warningCount, issues, summary };
}
