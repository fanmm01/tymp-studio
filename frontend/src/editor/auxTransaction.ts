import type { AstNote, AstResponse, AstVoice } from '../api/types';
import {
  applyTransactionText,
  buildLineRefShiftOps,
  detectHeadWidth,
  musicCharAt,
  splitDocLines,
  splitHeadMusic,
  type Caret,
  type DocOp,
  type Transaction,
} from './documentModel';

export type AuxSym = '.' | "'" | '*' | '+' | '-' | '~';

export function isAuxSym(ch: string): ch is AuxSym {
  return ch === '.' || ch === "'" || ch === '*' || ch === '+' || ch === '-' || ch === '~';
}

export function isOctaveAuxSym(sym: AuxSym): boolean {
  return sym === "'" || sym === '*' || sym === '.';
}

export function isAccidentalAuxSym(sym: AuxSym): boolean {
  return sym === '+' || sym === '-' || sym === '~';
}

export interface AuxCandidate {
  line: number;
  side: 'above' | 'below';
}

/**
 * Returns true when `lineNo` (sitting below `voice.line`) is bounded below by a non-numeric
 * barrier (`lyric`, `timestamp`, `chord`, `group_tail`, or group end) with NO other numeric voice
 * directly below it in the same zone — meaning bare single symbols on `lineNo` unambiguously
 * target `voice` above without requiring `\ ... \`.
 */
export function isBareBelowAuxLine(ast: AstResponse, voice: AstVoice, lineNo: number): boolean {
  if (lineNo <= voice.line && lineNo !== voice.line) return false;
  const group = ast.groups.find((g) => g.index === voice.groupIdx);
  const otherVoicesBelow = ast.voices.filter(
    (ov) => ov.groupIdx === voice.groupIdx && ov.isAccomp === voice.isAccomp && ov.line > lineNo
  );

  // If `ast.rows` has group rows, scan strictly below `lineNo` until a barrier or another numeric row.
  const groupRows = ast.rows
    .filter((r) => r.groupIdx === voice.groupIdx && r.line > lineNo)
    .sort((a, b) => a.line - b.line);
  if (groupRows.length > 0) {
    for (const r of groupRows) {
      if (group && group.accompSplitLine > 0 && !voice.isAccomp && r.line >= group.accompSplitLine) {
        return true;
      }
      if (r.role === 'lyric' || r.role === 'timestamp' || r.role === 'chord' || r.role === 'group_tail') {
        return true;
      }
      if (r.role === 'numeric' || otherVoicesBelow.some((ov) => ov.line === r.line)) {
        return false;
      }
    }
  }

  // Fallback for minimal AST fixtures without `rows` below `lineNo`:
  // allow bare below-aux when lyric barrier exists or the AST explicitly registered `lineNo` in `auxBelowLines`.
  if (voice.lyricLines.some((l) => l > lineNo)) return true;
  if (otherVoicesBelow.length > 0) return false;
  return voice.auxBelowLines.includes(lineNo);
}

/**
 * Returns true when `voice` can safely host a bare-symbol below-aux row directly under `voice.line`
 * (either bounded below by its own `lyricLines`, or last voice before `#timestamp:` / `}`).
 */
export function canVoiceHaveBareBelowAux(ast: AstResponse, voice: AstVoice): boolean {
  if (voice.lyricLines.some((l) => l > voice.line)) return true;
  return isBareBelowAuxLine(ast, voice, voice.line);
}

/**
 * Semantic-split candidate ordering with mutual spillover:
 * - Octave symbols (`'`, `*`, `.`): `auxAboveLines` first, then bare-capable `auxBelowLines`.
 * - Accidental symbols (`+`, `-`, `~`): bare-capable `auxBelowLines` first, then `auxAboveLines`.
 */
export function orderedCandidateAuxLines(
  ast: AstResponse,
  voice: AstVoice,
  sym: AuxSym
): AuxCandidate[] {
  const above = voice.auxAboveLines.map((line) => ({ line, side: 'above' as const }));
  const bareBelow = voice.auxBelowLines
    .filter((line) => isBareBelowAuxLine(ast, voice, line))
    .map((line) => ({ line, side: 'below' as const }));
  return isAccidentalAuxSym(sym) ? [...bareBelow, ...above] : [...above, ...bareBelow];
}

const SHARP_ORDER = ['F', 'C', 'G', 'D', 'A', 'E', 'B'] as const;
const FLAT_ORDER = ['B', 'E', 'A', 'D', 'G', 'C', 'F'] as const;

/**
 * Returns the 0-based source column of a note in the `.tymp` text line.
 * - Normal notes: `srcCol === col`
 * - Tuplet / subdivision members (`%`, `%%`, `[...]`): exact source column of the digit
 * - Synthetic tie-continuation pieces (`extn`): `-1` (never steals caret / aux targeting)
 */
export function noteSourceCol(n: Pick<AstNote, 'col' | 'srcCol'>): number {
  return typeof n.srcCol === 'number' ? n.srcCol : n.col;
}

/**
 * Diatonic accidental (`+1`, `-1`, or `0`) implied by key signature `fifths` for pitch letter `step`.
 */
export function keyRootAlter(fifths: number, step: string): number {
  const s = (step || '').toUpperCase();
  if (fifths > 0) {
    const idx = SHARP_ORDER.indexOf(s as (typeof SHARP_ORDER)[number]);
    return idx >= 0 && idx < fifths ? 1 : 0;
  }
  if (fifths < 0) {
    const idx = FLAT_ORDER.indexOf(s as (typeof FLAT_ORDER)[number]);
    return idx >= 0 && idx < -fifths ? -1 : 0;
  }
  return 0;
}

/**
 * Movable-do Jianpu accidental symbol relative to active key signature `fifths`.
 * For scale degrees `1..8`, computes `delta = note.alter - keyRootAlter(fifths, note.step)`
 * so e.g. `6-` in A major (`F♮`, alter=0, keyRootAlter=+1) displays `♭` (`♭6`),
 * and `6-` in D♭ major (`B𝄫`, alter=-2, keyRootAlter=-1) displays `♭` (`♭6`).
 * For absolute pitch letters (`degree === 0`), preserves absolute `note.alter`.
 */
export function formatJianpuAccidental(
  note: Pick<AstNote, 'degree' | 'step' | 'alter'>,
  fifths: number
): string {
  const delta =
    note.degree >= 1 && note.degree <= 8
      ? note.alter - keyRootAlter(fifths, note.step)
      : note.alter;
  if (delta >= 2) return '𝄪';
  if (delta === 1) return '♯';
  if (delta === -1) return '♭';
  if (delta <= -2) return '𝄫';
  return '';
}

function isEventDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '1' && ch <= '8';
}

/**
 * Returns true when typing a suffix character at `col` inside `voiceMusic` is inside a
 * syntactic context that MUST remain inline (unclosed `{...}` / `[...]` / `(...)` / `"..."`,
 * immediately after `^` / `|` / `\` / `>` / `[`, or inside an inline `|...` / `\...` / `@lN` / `*l` token).
 */
export function isProtectedInlineSuffixContext(voiceMusic: string, col: number): boolean {
  if (col < 0) return true;
  const limit = Math.min(col, voiceMusic.length);
  let inQuote = false;
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  for (let i = 0; i < limit; i++) {
    const c = voiceMusic[i];
    if (c === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (inQuote) continue;
    if (c === '{') braceDepth++;
    else if (c === '}' && braceDepth > 0) braceDepth--;
    else if (c === '[') bracketDepth++;
    else if (c === ']' && bracketDepth > 0) bracketDepth--;
    else if (c === '(') parenDepth++;
    else if (c === ')' && parenDepth > 0) parenDepth--;
  }
  if (inQuote || braceDepth > 0 || bracketDepth > 0 || parenDepth > 0) return true;

  const prev = col > 0 ? (voiceMusic[col - 1] ?? '') : '';
  if (prev === '^' || prev === '|' || prev === '\\' || prev === '>' || prev === '[') {
    return true;
  }

  // Check start of contiguous non-whitespace token immediately before or containing `col`
  const scanFrom =
    col < voiceMusic.length && voiceMusic[col] !== ' ' && voiceMusic[col] !== '\t'
      ? col
      : col - 1;
  if (scanFrom >= 0 && scanFrom < voiceMusic.length && voiceMusic[scanFrom] !== ' ' && voiceMusic[scanFrom] !== '\t') {
    let tokStart = scanFrom;
    while (tokStart > 0 && voiceMusic[tokStart - 1] !== ' ' && voiceMusic[tokStart - 1] !== '\t') {
      tokStart--;
    }
    const lead = voiceMusic[tokStart];
    if (lead === '|' || lead === '\\' || lead === '@' || lead === '*') {
      return true;
    }
  }
  return false;
}

/**
 * Resolves the target note column for EDIT-mode default aux-row suffix routing:
 * 1. Protected inline syntax context -> `-1` (fallback to inline write)
 * 2. Just typed a digit `1..8` at `caretCol - 1` -> `lastTypedNoteCol`
 * 3. Caret currently sits directly on a digit `1..8` -> `caretCol`
 * 4. Caret sits on an empty slot right after a digit `1..8` -> `caretCol - 1`
 * 5. Otherwise (e.g. `-` after space/mark as §4.8 stop mark) -> `-1`
 */
export function resolveEditSuffixTargetCol(
  voiceMusic: string,
  caretCol: number,
  lastTypedNoteCol: number | null
): number {
  if (isProtectedInlineSuffixContext(voiceMusic, caretCol)) return -1;
  if (
    lastTypedNoteCol !== null &&
    lastTypedNoteCol >= 0 &&
    lastTypedNoteCol === caretCol - 1 &&
    isEventDigit(voiceMusic[lastTypedNoteCol])
  ) {
    return lastTypedNoteCol;
  }
  if (isEventDigit(voiceMusic[caretCol])) {
    return caretCol;
  }
  if (
    caretCol > 0 &&
    isEventDigit(voiceMusic[caretCol - 1]) &&
    (voiceMusic[caretCol] === undefined || voiceMusic[caretCol] === ' ')
  ) {
    return caretCol - 1;
  }
  return -1;
}

export interface PreferAuxSuffixResult extends Transaction {
  auxSide: 'above' | 'below';
  insertedRowSide?: 'above' | 'below';
  insertedAt?: number;
  nextVoiceLine: number;
}

/**
 * EDIT-mode default suffix routing (v1.1: never falls back to inline right-of-note write):
 * 1. Semantic split & mutual spillover across existing free candidate aux rows:
 *    - Octave symbols (`'`, `*`, `.`): `auxAboveLines` first, then bare-capable `auxBelowLines`.
 *    - Accidental symbols (`+`, `-`, `~`): bare-capable `auxBelowLines` first, then `auxAboveLines`.
 * 2. When all existing candidate aux rows are occupied/inside `pipeSpans` (or none exist yet):
 *    - If `canVoiceHaveBareBelowAux(ast, voice)` and no bare below-aux row exists yet (e.g. legacy
 *      3-row vocal score), atomically inserts a bare below-aux row at `voiceLine + 1` and shifts `@lN`.
 *    - Otherwise atomically stacks a new blank `||`-aligned above-aux row (reusing the v1.0 extensible
 *      above-aux row mechanism), shifts `@lN`, and shifts `nextCaret.line` / `nextVoiceLine` by `+1`.
 */
export function buildPreferAuxSuffixTx(
  text: string,
  voiceLine: number,
  caretCol: number,
  targetCol: number,
  sym: AuxSym,
  ast: AstResponse
): PreferAuxSuffixResult | null {
  if (targetCol < 0) return null;
  const voice = ast.voices.find((v) => v.line === voiceLine);
  if (!voice) return null;
  const candidates = orderedCandidateAuxLines(ast, voice, sym);

  const { lines } = splitDocLines(text);
  const headWidth = ast.headWidth > 0 ? ast.headWidth : detectHeadWidth(lines);

  let chosen: AuxCandidate | null = null;
  for (const cand of candidates) {
    if (isInsidePipeSpan(ast, cand.line, targetCol)) continue;
    const ch = musicCharAt(lines, cand.line, targetCol);
    if (ch === '' || ch === ' ') {
      chosen = cand;
      break;
    }
  }
  if (chosen) {
    return {
      label: `Suffix '${sym}' -> ${chosen.side} aux L${chosen.line}:${targetCol}`,
      ops: [{ kind: 'set_music_char', line: chosen.line, col: targetCol, char: sym, headWidth }],
      prevCaret: { line: voiceLine, col: caretCol },
      nextCaret: { line: voiceLine, col: caretCol },
      auxSide: chosen.side,
      nextVoiceLine: voiceLine,
    };
  }

  // All existing candidate aux rows occupied (or missing): insert a new aux row instead of writing inline!
  const aboveLines = voice.auxAboveLines ?? [];
  const bareBelow = (voice.auxBelowLines ?? []).filter((ln) => isBareBelowAuxLine(ast, voice, ln));
  const canInsertBelow = canVoiceHaveBareBelowAux(ast, voice) && bareBelow.length === 0;
  const hasBars = lines.some((l) => l.includes('||'));
  const blankRow = hasBars ? ' '.repeat(headWidth) + '||' : '';

  const insertedSide: 'above' | 'below' = canInsertBelow ? 'below' : 'above';
  const insertedAt = canInsertBelow
    ? voiceLine + 1
    : aboveLines.length > 0
      ? Math.min(...aboveLines)
      : voiceLine;
  const nextVoiceLine = canInsertBelow ? voiceLine : voiceLine + 1;

  const ops: DocOp[] = [
    ...buildLineRefShiftOps(lines, insertedAt, +1),
    { kind: 'insert_line', line: insertedAt, text: blankRow },
    { kind: 'set_music_char', line: insertedAt, col: targetCol, char: sym, headWidth },
  ];

  return {
    label: `Suffix '${sym}' -> new ${insertedSide} aux L${insertedAt}:${targetCol}`,
    ops,
    prevCaret: { line: voiceLine, col: caretCol },
    nextCaret: { line: nextVoiceLine, col: caretCol },
    autoCreatedAuxLine: insertedAt,
    auxSide: insertedSide,
    insertedRowSide: insertedSide,
    insertedAt,
    nextVoiceLine,
  };
}

export interface InsertAuxRowOpts {
  side: 'above' | 'below';
  count?: number;
  caretCol?: number;
  focusInserted?: boolean;
}

/**
 * Unified extensible transaction builder to insert blank `||`-aligned aux row(s) above or below a voice,
 * atomically shifting all `@lN` / `@lN^±M` line references >= insertedAt by `+count`.
 * - `side: 'above'`: stacks `count` (1..4) blank rows above the voice's topmost existing `auxAboveLines`.
 * - `side: 'below'`: inserts `count` (1..2) blank rows directly below the voice (only when `canVoiceHaveBareBelowAux`).
 */
export function buildInsertAuxRowTx(
  text: string,
  voiceLine: number,
  ast: AstResponse,
  opts: InsertAuxRowOpts
): Transaction | null {
  const voice = ast.voices.find((v) => v.line === voiceLine);
  if (!voice) return null;
  const caretCol = Math.max(0, opts.caretCol ?? 0);
  const { lines } = splitDocLines(text);
  const headWidth = ast.headWidth > 0 ? ast.headWidth : detectHeadWidth(lines);
  const hasBars = lines.some((l) => l.includes('||'));
  const blankRow = hasBars ? ' '.repeat(headWidth) + '||' : '';

  if (opts.side === 'below') {
    if (!canVoiceHaveBareBelowAux(ast, voice)) return null;
    const count = Math.max(1, Math.min(2, Math.floor(opts.count ?? 1)));
    const bareBelow = voice.auxBelowLines.filter((ln) => isBareBelowAuxLine(ast, voice, ln));
    const insertedAt = bareBelow.length > 0 ? Math.max(...bareBelow) + 1 : voiceLine + 1;
    const ops: DocOp[] = [...buildLineRefShiftOps(lines, insertedAt, +count)];
    for (let k = 0; k < count; k++) {
      ops.push({ kind: 'insert_line', line: insertedAt + k, text: blankRow });
    }
    return {
      label: `添加下方附加行 (+${count})`,
      ops,
      prevCaret: { line: voiceLine, col: caretCol },
      nextCaret: { line: opts.focusInserted ? insertedAt : voiceLine, col: caretCol },
      autoCreatedAuxLine: insertedAt,
    };
  }

  const count = Math.max(1, Math.min(4, Math.floor(opts.count ?? 1)));
  const insertedAt = voice.auxAboveLines.length > 0 ? Math.min(...voice.auxAboveLines) : voiceLine;
  const ops: DocOp[] = [...buildLineRefShiftOps(lines, insertedAt, +count)];
  for (let k = 0; k < count; k++) {
    ops.push({ kind: 'insert_line', line: insertedAt + k, text: blankRow });
  }
  return {
    label: `添加上方附加行 (+${count})`,
    ops,
    prevCaret: { line: voiceLine, col: caretCol },
    nextCaret: { line: opts.focusInserted ? insertedAt : voiceLine + count, col: caretCol },
    autoCreatedAuxLine: insertedAt,
  };
}

/**
 * Convenience future-extensible API: adds `count` (default 1) stacked above-aux row(s) to a voice
 * and atomically renumbers `@lN` / `@lN^±M` references.
 */
export function buildAddAboveAuxRowTx(
  text: string,
  voiceLine: number,
  ast: AstResponse,
  count = 1,
  caretCol = 0,
  focusInserted = false
): Transaction | null {
  return buildInsertAuxRowTx(text, voiceLine, ast, {
    side: 'above',
    count,
    caretCol,
    focusInserted,
  });
}

/**
 * Convenience API for legacy 3-row vocal scores: inserts a dedicated bare below-aux row between
 * `voiceLine` and its lyric line (if none exists yet), or returns `null` if one already exists or cannot be added.
 */
export function buildEnsureBelowAuxRowTx(
  text: string,
  voiceLine: number,
  ast: AstResponse,
  caretCol = 0,
  focusInserted = false
): Transaction | null {
  const voice = ast.voices.find((v) => v.line === voiceLine);
  if (!voice) return null;
  const bareBelow = voice.auxBelowLines.filter((ln) => isBareBelowAuxLine(ast, voice, ln));
  if (bareBelow.length > 0) return null;
  return buildInsertAuxRowTx(text, voiceLine, ast, {
    side: 'below',
    count: 1,
    caretCol,
    focusInserted,
  });
}

export function isInsidePipeSpan(ast: AstResponse, lineNo: number, col: number): boolean {
  const row = ast.rows.find((r) => r.line === lineNo);
  if (!row || !row.pipeSpans.length) return false;
  return row.pipeSpans.some(([s, e]) => col >= s && col < e);
}

/**
 * Insert (AUX-INS) mode transaction with semantic split & mutual spillover:
 * - Octaves (`'`, `*`, `.`) prefer `auxAboveLines`, spilling over to bare-capable `auxBelowLines`.
 * - Accidentals (`+`, `-`, `~`) prefer bare-capable `auxBelowLines`, spilling over to `auxAboveLines`.
 * When all existing candidate aux rows at `col` are occupied (or inside a `|...` segment):
 * - If the voice can safely host a bare below-aux row and doesn't have one yet (e.g. legacy 3-row score),
 *   atomically inserts a below-aux row at `voiceLine + 1` (keeping `voiceLine` unshifted) and shifts `@lN`.
 * - Otherwise atomically stacks a new blank `||`-aligned above-aux row above `aboveLines` and shifts `@lN`.
 */
export function buildAuxInsertTx(
  text: string,
  voiceLine: number,
  col: number,
  sym: AuxSym,
  ast: AstResponse
): Transaction {
  const { lines } = splitDocLines(text);
  const headWidth = ast.headWidth > 0 ? ast.headWidth : detectHeadWidth(lines);
  const voice = ast.voices.find((v) => v.line === voiceLine);
  const aboveLines = voice?.auxAboveLines ?? [];
  const bareBelow = voice ? voice.auxBelowLines.filter((ln) => isBareBelowAuxLine(ast, voice, ln)) : [];
  const candidates = voice ? orderedCandidateAuxLines(ast, voice, sym) : [];

  let targetLine = -1;
  for (const cand of candidates) {
    if (isInsidePipeSpan(ast, cand.line, col)) continue;
    const ch = musicCharAt(lines, cand.line, col);
    if (ch === '' || ch === ' ') {
      targetLine = cand.line;
      break;
    }
  }

  const ops: DocOp[] = [];
  let insertedAt = -1;
  let insertedAbove = false;

  if (targetLine < 0) {
    const canInsertBelow = Boolean(voice && canVoiceHaveBareBelowAux(ast, voice) && bareBelow.length === 0);
    if (canInsertBelow) {
      insertedAt = voiceLine + 1;
      insertedAbove = false;
    } else {
      insertedAt = aboveLines.length > 0 ? Math.min(...aboveLines) : voiceLine;
      insertedAbove = true;
    }
    // Shift @lN references BEFORE inserting so op line numbers match pre-insert indices
    const shiftOps = buildLineRefShiftOps(lines, insertedAt, +1);
    ops.push(...shiftOps);
    const hasBars = lines.some((l) => l.includes('||'));
    const blankRow = hasBars ? ' '.repeat(headWidth) + '||' : '';
    ops.push({ kind: 'insert_line', line: insertedAt, text: blankRow });
    targetLine = insertedAt;
  }

  ops.push({ kind: 'set_music_char', line: targetLine, col, char: sym, headWidth });

  return {
    label: `Aux '${sym}' at L${voiceLine}:${col}`,
    ops,
    prevCaret: { line: voiceLine, col },
    nextCaret: { line: insertedAt > 0 && insertedAbove ? voiceLine + 1 : voiceLine, col },
    autoCreatedAuxLine: insertedAt > 0 ? insertedAt : undefined,
  };
}

/**
 * In AUX-INS mode, Backspace/Delete pops the outermost auxiliary symbol at `col` across
 * stacked above-aux rows, bare below-aux rows, and primary above-aux row without touching
 * the underlying numeric note digit.
 */
export function buildAuxPopTx(
  text: string,
  voiceLine: number,
  col: number,
  ast: AstResponse,
  autoCreatedLines?: Set<number>
): Transaction | null {
  const { lines } = splitDocLines(text);
  const headWidth = ast.headWidth > 0 ? ast.headWidth : detectHeadWidth(lines);
  const voice = ast.voices.find((v) => v.line === voiceLine);
  if (!voice) return null;
  const aboveLines = voice.auxAboveLines ?? [];
  const bareBelow = (voice.auxBelowLines ?? []).filter((ln) => isBareBelowAuxLine(ast, voice, ln));
  // Deterministic LIFO order: farthest stacked above -> farthest below -> primary above
  const popOrder: number[] = [
    ...aboveLines.slice(1).reverse(),
    ...bareBelow.slice().reverse(),
    ...(aboveLines.length > 0 ? [aboveLines[0]] : []),
  ];
  if (!popOrder.length) return null;

  for (const al of popOrder) {
    if (isInsidePipeSpan(ast, al, col)) continue;
    const ch = musicCharAt(lines, al, col);
    if (isAuxSym(ch)) {
      const ops: DocOp[] = [
        { kind: 'set_music_char', line: al, col, char: ' ', headWidth },
      ];
      let caretLine = voiceLine;
      // Optional auto-collapse if this aux row was auto-created and is now completely blank
      if (autoCreatedLines?.has(al)) {
        const { head, music } = splitHeadMusic(lines[al - 1]);
        const nextM = music.slice(0, col) + ' ' + music.slice(col + 1);
        if (head.trim() === '' && nextM.trim() === '') {
          ops.push({ kind: 'delete_line', line: al });
          // Shift @lN references pointing strictly after deleted line down by -1
          const afterDel = [...lines];
          afterDel.splice(al - 1, 1);
          ops.push(...buildLineRefShiftOps(afterDel, al + 1, -1));
          if (al < voiceLine) caretLine = voiceLine - 1;
        }
      }
      return {
        label: `Pop aux '${ch}' at L${voiceLine}:${col}`,
        ops,
        prevCaret: { line: voiceLine, col },
        nextCaret: { line: caretLine, col },
        toast: `已移除机动符号 '${ch}'`,
      };
    }
  }
  return null;
}

/**
 * Inserts a pipe/backslash directive segment (e.g. `|@[3-6-]`, `|>5|`, `|__1234`) into
 * an above-aux row at `col`, auto-inserting a fresh row if occupied.
 */
export function buildAuxSegmentTx(
  text: string,
  voiceLine: number,
  col: number,
  segment: string,
  ast: AstResponse
): Transaction {
  const { lines } = splitDocLines(text);
  const headWidth = ast.headWidth > 0 ? ast.headWidth : detectHeadWidth(lines);
  const voice = ast.voices.find((v) => v.line === voiceLine);
  const aboveLines = voice?.auxAboveLines ?? [];
  const segLen = segment.length;

  let targetLine = -1;
  for (const al of aboveLines) {
    let free = true;
    for (let c = col; c < col + segLen; c++) {
      const ch = musicCharAt(lines, al, c);
      if (ch !== '' && ch !== ' ') {
        free = false;
        break;
      }
    }
    if (free) {
      targetLine = al;
      break;
    }
  }

  const ops: DocOp[] = [];
  let insertedAt = -1;
  if (targetLine < 0) {
    insertedAt = aboveLines.length > 0 ? Math.min(...aboveLines) : voiceLine;
    ops.push(...buildLineRefShiftOps(lines, insertedAt, +1));
    const hasBars = lines.some((l) => l.includes('||'));
    ops.push({ kind: 'insert_line', line: insertedAt, text: hasBars ? ' '.repeat(headWidth) + '||' : '' });
    targetLine = insertedAt;
  }
  ops.push({
    kind: 'splice_music',
    line: targetLine,
    start: col,
    deleteCount: segLen,
    insert: segment,
    headWidth,
  });
  return {
    label: `Insert aux segment '${segment}'`,
    ops,
    prevCaret: { line: voiceLine, col },
    nextCaret: { line: insertedAt > 0 ? voiceLine + 1 : voiceLine, col },
    autoCreatedAuxLine: insertedAt > 0 ? insertedAt : undefined,
  };
}

export interface VoiceClipboardBundle {
  kind: 'tymp-voice-bundle';
  width: number;
  numericSlice: string;
  auxAboveSlices: string[]; // nearest-to-voice first
  auxBelowSlices?: string[]; // nearest-to-voice first (bare below-aux rows)
  /** Optional multi-row / disjoint rectangular copy rows relative to top-left `(baseLineIdx, baseCol)`. */
  multiRows?: {
    rowOffset: number;
    colOffset: number;
    bundle: VoiceClipboardBundle;
  }[];
}

/**
 * Resolves target columns for batch AUX-INS operations across a voice's selections:
 * prefers pitched note onset columns inside the selected ranges; if none fall inside
 * (e.g. empty slot or resting area), falls back to every selected column.
 */
function pickAuxTargetCols(
  voice: AstResponse['voices'][number],
  ranges: { colStart: number; colEnd: number }[]
): number[] {
  const noteCols = new Set<number>();
  for (const n of voice.notes) {
    if (n.isRest || n.isChord) continue;
    const sc = noteSourceCol(n);
    if (sc < 0) continue;
    for (const r of ranges) {
      if (sc >= r.colStart && sc < r.colEnd) {
        noteCols.add(sc);
        break;
      }
    }
  }
  if (noteCols.size > 0) return [...noteCols].sort((a, b) => a - b);
  const allCols = new Set<number>();
  for (const r of ranges) {
    for (let c = r.colStart; c < r.colEnd; c++) allCols.add(c);
  }
  return [...allCols].sort((a, b) => a - b);
}

/**
 * Batch AUX-INS symbol insertion across multiple selections (potentially spanning multiple voices)
 * inside ONE atomic Undo transaction. Processes bottom-to-top by `voiceLine` so any auto-inserted
 * blank above-aux row never shifts line numbers of voices still waiting to be processed!
 */
export function buildBatchAuxInsertTx(
  text: string,
  selections: readonly { line: number; colStart: number; colEnd: number }[],
  sym: AuxSym,
  ast: AstResponse,
  prevCaret: { line: number; col: number }
): { tx: Transaction | null; count: number } {
  const byVoice = new Map<number, { colStart: number; colEnd: number }[]>();
  for (const s of selections) {
    const v = ast.voices.find((x) => x.line === s.line);
    if (!v || s.colEnd <= s.colStart) continue;
    const arr = byVoice.get(v.line) ?? [];
    arr.push({ colStart: s.colStart, colEnd: s.colEnd });
    byVoice.set(v.line, arr);
  }
  if (byVoice.size === 0) return { tx: null, count: 0 };

  const { lines } = splitDocLines(text);
  const headWidth = ast.headWidth > 0 ? ast.headWidth : detectHeadWidth(lines);
  const hasBars = lines.some((l) => l.includes('||'));
  const workLines = [...lines];
  const ops: DocOp[] = [];
  let totalCount = 0;
  let caretLineShift = 0;

  // Descending voiceLine order keeps earlier (smaller) line numbers valid across inserts
  const voiceLines = [...byVoice.keys()].sort((a, b) => b - a);
  for (const vLine of voiceLines) {
    const voice = ast.voices.find((x) => x.line === vLine)!;
    const cols = pickAuxTargetCols(voice, byVoice.get(vLine)!);
    if (!cols.length) continue;

    // Semantic-split candidates across both above and bare below aux rows
    const above = [...voice.auxAboveLines];
    const bareBelow = voice.auxBelowLines.filter((ln) => isBareBelowAuxLine(ast, voice, ln));
    const candidates = orderedCandidateAuxLines(ast, voice, sym);
    const occupied = new Map<number, Set<number>>();
    for (const c of candidates) {
      occupied.set(c.line, new Set());
    }

    const needNewCols: number[] = [];
    const directWrites: { line: number; col: number }[] = [];

    for (const col of cols) {
      let chosen = -1;
      for (const cand of candidates) {
        if (isInsidePipeSpan(ast, cand.line, col)) continue;
        if (occupied.get(cand.line)?.has(col)) continue;
        const ch = musicCharAt(workLines, cand.line, col);
        if (ch === '' || ch === ' ') {
          chosen = cand.line;
          break;
        }
      }
      if (chosen >= 0) {
        occupied.get(chosen)!.add(col);
        directWrites.push({ line: chosen, col });
      } else {
        needNewCols.push(col);
      }
    }

    let insertedAt = -1;
    if (needNewCols.length > 0) {
      const insertBelow = canVoiceHaveBareBelowAux(ast, voice) && bareBelow.length === 0;
      insertedAt = insertBelow ? vLine + 1 : above.length > 0 ? Math.min(...above) : vLine;
      const shiftOps = buildLineRefShiftOps(workLines, insertedAt, +1);
      ops.push(...shiftOps);
      const blankRow = hasBars ? ' '.repeat(headWidth) + '||' : '';
      ops.push({ kind: 'insert_line', line: insertedAt, text: blankRow });
      workLines.splice(insertedAt - 1, 0, blankRow);
      if (insertedAt <= prevCaret.line) caretLineShift += 1;
    }

    for (const dw of directWrites) {
      const targetLn = insertedAt > 0 && dw.line >= insertedAt ? dw.line + 1 : dw.line;
      ops.push({ kind: 'set_music_char', line: targetLn, col: dw.col, char: sym, headWidth });
      totalCount++;
    }
    for (const col of needNewCols) {
      ops.push({ kind: 'set_music_char', line: insertedAt, col, char: sym, headWidth });
      totalCount++;
    }
  }

  if (totalCount === 0) return { tx: null, count: 0 };
  return {
    count: totalCount,
    tx: {
      label: `批量写入 '${sym}' (${totalCount} 处)`,
      ops,
      prevCaret,
      nextCaret: { line: prevCaret.line + caretLineShift, col: prevCaret.col },
    },
  };
}

/** Batch AUX-INS pop (Backspace/Delete) removing the topmost aux symbol on every selected column. */
export function buildBatchAuxPopTx(
  text: string,
  selections: readonly { line: number; colStart: number; colEnd: number }[],
  ast: AstResponse,
  prevCaret: { line: number; col: number }
): { tx: Transaction | null; count: number } {
  const { lines } = splitDocLines(text);
  const headWidth = ast.headWidth > 0 ? ast.headWidth : detectHeadWidth(lines);
  const ops: DocOp[] = [];
  const popped = new Set<string>();

  for (const s of selections) {
    const voice = ast.voices.find((x) => x.line === s.line);
    if (!voice) continue;
    const bareBelow = (voice.auxBelowLines ?? []).filter((ln) => isBareBelowAuxLine(ast, voice, ln));
    const popOrder = [
      ...voice.auxAboveLines.slice(1).reverse(),
      ...bareBelow.slice().reverse(),
      ...(voice.auxAboveLines.length > 0 ? [voice.auxAboveLines[0]] : []),
    ];
    if (!popOrder.length) continue;
    for (let col = s.colStart; col < s.colEnd; col++) {
      for (const al of popOrder) {
        if (isInsidePipeSpan(ast, al, col)) continue;
        const key = `${al}:${col}`;
        if (popped.has(key)) continue;
        const ch = musicCharAt(lines, al, col);
        if (isAuxSym(ch)) {
          popped.add(key);
          ops.push({ kind: 'set_music_char', line: al, col, char: ' ', headWidth });
          break;
        }
      }
    }
  }
  if (!ops.length) return { tx: null, count: 0 };
  return {
    count: ops.length,
    tx: {
      label: `批量移除机动符号 (${ops.length} 处)`,
      ops,
      prevCaret,
      nextCaret: prevCaret,
    },
  };
}

export function copyVoiceBundle(
  text: string,
  voiceLine: number,
  colStart: number,
  colEnd: number,
  ast: AstResponse | null
): VoiceClipboardBundle {
  const lo = Math.max(0, Math.min(colStart, colEnd));
  const hi = Math.max(lo + 1, Math.max(colStart, colEnd));
  const width = hi - lo;
  const { lines } = splitDocLines(text);
  const sliceOf = (ln: number) => {
    const m = splitHeadMusic(lines[ln - 1] ?? '').music;
    return m.slice(lo, hi).padEnd(width, ' ');
  };
  const voice = ast?.voices.find((v) => v.line === voiceLine);
  const auxAboveSlices = (voice?.auxAboveLines ?? [])
    .map(sliceOf)
    .filter((s) => s.trim().length > 0);
  const bareBelowLines =
    voice && ast ? voice.auxBelowLines.filter((ln) => isBareBelowAuxLine(ast, voice, ln)) : [];
  const auxBelowSlices = bareBelowLines.map(sliceOf).filter((s) => s.trim().length > 0);
  return {
    kind: 'tymp-voice-bundle',
    width,
    numericSlice: sliceOf(voiceLine),
    auxAboveSlices,
    ...(auxBelowSlices.length > 0 ? { auxBelowSlices } : {}),
  };
}

export function buildPasteVoiceBundleTx(
  text: string,
  voiceLine: number,
  col: number,
  bundle: VoiceClipboardBundle,
  includeAux: boolean,
  ast: AstResponse | null
): Transaction {
  const { lines } = splitDocLines(text);
  const headWidth = ast && ast.headWidth > 0 ? ast.headWidth : detectHeadWidth(lines);
  const workLines = [...lines];
  const ops: DocOp[] = [];
  let curVoiceLine = voiceLine;

  const voice = ast?.voices.find((v) => v.line === voiceLine);
  const canBelow = Boolean(voice && ast && canVoiceHaveBareBelowAux(ast, voice));
  const rawBelowSlices = includeAux ? (bundle.auxBelowSlices ?? []) : [];
  // If target voice cannot host bare below-aux (e.g. between two lyricless voices), spill below slices to above
  const effectiveAboveSlices = includeAux
    ? canBelow
      ? bundle.auxAboveSlices
      : [...bundle.auxAboveSlices, ...rawBelowSlices]
    : [];
  const effectiveBelowSlices = includeAux && canBelow ? rawBelowSlices : [];

  const auxCount = effectiveAboveSlices.length;
  const existingAbove = voice?.auxAboveLines ?? [];
  const needInsertAbove = Math.max(0, auxCount - existingAbove.length);
  const targetAbove = [...existingAbove];
  const existingBelow =
    voice && ast ? voice.auxBelowLines.filter((ln) => isBareBelowAuxLine(ast, voice, ln)) : [];
  const targetBelow = [...existingBelow];
  const hasBars = lines.some((l) => l.includes('||'));
  const blank = hasBars ? ' '.repeat(headWidth) + '||' : '';

  if (needInsertAbove > 0) {
    const insertAt = existingAbove.length > 0 ? Math.min(...existingAbove) : voiceLine;
    ops.push(...buildLineRefShiftOps(workLines, insertAt, needInsertAbove));
    for (let k = 0; k < needInsertAbove; k++) {
      ops.push({ kind: 'insert_line', line: insertAt + k, text: blank });
      workLines.splice(insertAt - 1 + k, 0, blank);
    }
    // Re-map line numbers after insertion
    for (let i = 0; i < targetAbove.length; i++) targetAbove[i] += needInsertAbove;
    for (let k = needInsertAbove - 1; k >= 0; k--) targetAbove.push(insertAt + k);
    for (let i = 0; i < targetBelow.length; i++) targetBelow[i] += needInsertAbove;
    curVoiceLine += needInsertAbove;
  }

  const belowCount = effectiveBelowSlices.length;
  const needInsertBelow = Math.max(0, belowCount - targetBelow.length);
  if (needInsertBelow > 0) {
    const insertAt = targetBelow.length > 0 ? Math.max(...targetBelow) + 1 : curVoiceLine + 1;
    ops.push(...buildLineRefShiftOps(workLines, insertAt, needInsertBelow));
    for (let k = 0; k < needInsertBelow; k++) {
      ops.push({ kind: 'insert_line', line: insertAt + k, text: blank });
      workLines.splice(insertAt - 1 + k, 0, blank);
      targetBelow.push(insertAt + k);
    }
  }

  ops.push({
    kind: 'splice_music',
    line: curVoiceLine,
    start: col,
    deleteCount: bundle.width,
    insert: bundle.numericSlice,
    headWidth,
  });

  for (let i = 0; i < auxCount; i++) {
    ops.push({
      kind: 'splice_music',
      line: targetAbove[i],
      start: col,
      deleteCount: bundle.width,
      insert: effectiveAboveSlices[i],
      headWidth,
    });
  }
  for (let i = 0; i < belowCount; i++) {
    ops.push({
      kind: 'splice_music',
      line: targetBelow[i],
      start: col,
      deleteCount: bundle.width,
      insert: effectiveBelowSlices[i],
      headWidth,
    });
  }

  return {
    label: `Paste ${bundle.width} cols at L${voiceLine}:${col}`,
    ops,
    prevCaret: { line: voiceLine, col },
    nextCaret: { line: curVoiceLine, col: col + bundle.width },
  };
}

/**
 * Multi-row clipboard paste transaction preserving BOTH `auxAboveSlices` and `auxBelowSlices`
 * (spilling below-aux to above-aux when a target voice cannot host bare below-aux, and
 * auto-inserting missing aux rows bottom-to-top while keeping `@lN` references aligned).
 */
export function buildMultiRowPasteBundleTx(
  text: string,
  caret: Caret,
  navLines: readonly number[],
  bundle: VoiceClipboardBundle,
  includeAux: boolean,
  ast: AstResponse | null
): Transaction | null {
  const multiRows = bundle.multiRows;
  if (!multiRows || multiRows.length === 0) return null;
  const { lines } = splitDocLines(text);
  const headWidth = ast && ast.headWidth > 0 ? ast.headWidth : detectHeadWidth(lines);
  const startNav = Math.max(0, navLines.indexOf(caret.line));

  interface TargetEntry {
    targetLine: number;
    tCol: number;
    width: number;
    numericSlice: string;
    effectiveAbove: string[];
    effectiveBelow: string[];
  }

  const byLine = new Map<number, TargetEntry[]>();
  for (const mr of multiRows) {
    const targetLine = navLines[startNav + mr.rowOffset];
    if (!targetLine) continue;
    const tCol = caret.col + mr.colOffset;
    const tv = ast?.voices.find((v) => v.line === targetLine);
    const canBelow = Boolean(tv && ast && canVoiceHaveBareBelowAux(ast, tv));
    const rawBelow = includeAux ? (mr.bundle.auxBelowSlices ?? []) : [];
    const effectiveAbove = includeAux
      ? canBelow
        ? mr.bundle.auxAboveSlices
        : [...mr.bundle.auxAboveSlices, ...rawBelow]
      : [];
    const effectiveBelow = includeAux && canBelow ? rawBelow : [];
    const list = byLine.get(targetLine);
    const item: TargetEntry = {
      targetLine,
      tCol,
      width: mr.bundle.width,
      numericSlice: mr.bundle.numericSlice,
      effectiveAbove,
      effectiveBelow,
    };
    if (list) list.push(item);
    else byLine.set(targetLine, [item]);
  }
  if (byLine.size === 0) return null;

  const workLines = [...lines];
  const ops: DocOp[] = [];
  const hasBars = lines.some((l) => l.includes('||'));
  const blank = hasBars ? ' '.repeat(headWidth) + '||' : '';
  let nextCaretLine = caret.line;

  // Process distinct target lines bottom-to-top so inserted aux rows never shift unprocessed lines above.
  const targetLinesDesc = [...byLine.keys()].sort((a, b) => b - a);
  for (const targetLine of targetLinesDesc) {
    const entries = byLine.get(targetLine)!.slice().sort((a, b) => b.tCol - a.tCol);
    const tv = ast?.voices.find((v) => v.line === targetLine);
    let curVoiceLine = targetLine;
    const existingAbove = tv?.auxAboveLines ?? [];
    const targetAbove = [...existingAbove];
    const existingBelow =
      tv && ast ? tv.auxBelowLines.filter((ln) => isBareBelowAuxLine(ast, tv, ln)) : [];
    const targetBelow = [...existingBelow];

    if (includeAux && tv) {
      const maxAbove = Math.max(0, ...entries.map((e) => e.effectiveAbove.length));
      const maxBelow = Math.max(0, ...entries.map((e) => e.effectiveBelow.length));

      const needInsertAbove = Math.max(0, maxAbove - existingAbove.length);
      if (needInsertAbove > 0) {
        const insertAt = existingAbove.length > 0 ? Math.min(...existingAbove) : targetLine;
        ops.push(...buildLineRefShiftOps(workLines, insertAt, needInsertAbove));
        for (let k = 0; k < needInsertAbove; k++) {
          ops.push({ kind: 'insert_line', line: insertAt + k, text: blank });
          workLines.splice(insertAt - 1 + k, 0, blank);
        }
        for (let i = 0; i < targetAbove.length; i++) targetAbove[i] += needInsertAbove;
        for (let k = needInsertAbove - 1; k >= 0; k--) targetAbove.push(insertAt + k);
        for (let i = 0; i < targetBelow.length; i++) targetBelow[i] += needInsertAbove;
        curVoiceLine += needInsertAbove;
        if (insertAt <= nextCaretLine) nextCaretLine += needInsertAbove;
      }

      const needInsertBelow = Math.max(0, maxBelow - targetBelow.length);
      if (needInsertBelow > 0) {
        const insertAt = targetBelow.length > 0 ? Math.max(...targetBelow) + 1 : curVoiceLine + 1;
        ops.push(...buildLineRefShiftOps(workLines, insertAt, needInsertBelow));
        for (let k = 0; k < needInsertBelow; k++) {
          ops.push({ kind: 'insert_line', line: insertAt + k, text: blank });
          workLines.splice(insertAt - 1 + k, 0, blank);
          targetBelow.push(insertAt + k);
        }
        if (insertAt <= nextCaretLine) nextCaretLine += needInsertBelow;
      }
    }

    for (const e of entries) {
      ops.push({
        kind: 'splice_music',
        line: curVoiceLine,
        start: e.tCol,
        deleteCount: e.width,
        insert: e.numericSlice,
        headWidth,
      });
      if (includeAux && tv) {
        for (let ai = 0; ai < Math.min(targetAbove.length, e.effectiveAbove.length); ai++) {
          ops.push({
            kind: 'splice_music',
            line: targetAbove[ai],
            start: e.tCol,
            deleteCount: e.width,
            insert: e.effectiveAbove[ai],
            headWidth,
          });
        }
        for (let bi = 0; bi < Math.min(targetBelow.length, e.effectiveBelow.length); bi++) {
          ops.push({
            kind: 'splice_music',
            line: targetBelow[bi],
            start: e.tCol,
            deleteCount: e.width,
            insert: e.effectiveBelow[bi],
            headWidth,
          });
        }
      }
    }
  }

  if (ops.length === 0) return null;
  return {
    label: `批量粘贴 ${multiRows.length} 处`,
    ops,
    prevCaret: caret,
    nextCaret: { line: nextCaretLine, col: caret.col + bundle.width },
  };
}

export function naturalTarget(music: string, caret: number, last: number | null) {
  const direct = resolveEditSuffixTargetCol(music, caret, last);
  if (direct >= 0 || isProtectedInlineSuffixContext(music, caret)) return direct;
  let pos = caret;
  if (!music[pos]?.trim()) pos--;
  if (!isAuxSym(music[pos])) return -1;
  while (pos > 0 && isAuxSym(music[pos])) pos--;
  return isEventDigit(music[pos]) ? pos : -1;
}

/** Remove just the selected notes' accidentals, without shifting any music columns. */
export function naturalize(
  content: string, ast: AstResponse, caret: Caret,
  ranges: { line: number; colStart: number; colEnd: number }[]
): Transaction {
  const ops: DocOp[] = [];
  const lines = splitDocLines(content).lines;
  const headWidth = ast.headWidth || detectHeadWidth(lines);
  const missing = new Map<number, number[]>();
  for (const v of ast.voices) {
    const targets = ranges.filter(r => r.line === v.line);
    if (!targets.length) continue;
    const raw = splitHeadMusic(lines[v.line - 1]).music;
    const candidates = orderedCandidateAuxLines(ast, v, '~');
    for (const n of v.notes) {
      const col = noteSourceCol(n);
      if (n.isRest || n.isChord || n.tieStop || !targets.some(r => col >= r.colStart && col < r.colEnd)) continue;
      if (!/^[1-8A-G]$/.test(raw[col] ?? '') || isInsidePipeSpan(ast, v.line, col)) continue;
      const suffix = raw.slice(col + 1).match(/^[+~*'.-]+/)?.[0] ?? '';
      const oct = suffix.replace(/[+~-]/g, '');
      if (oct !== suffix) {
        ops.push({ kind: 'splice_music', line: v.line, start: col + 1, deleteCount: suffix.length,
          insert: oct.padEnd(suffix.length), headWidth });
      }
      let slot = 0;
      let already = false;
      const occupied: number[] = [];
      for (const { line } of candidates) {
        if (isInsidePipeSpan(ast, line, col)) continue;
        const ch = musicCharAt(lines, line, col);
        if (/^[+~-]$/.test(ch)) {
          occupied.push(line);
          if (ch === '~') already = true;
          slot = line;
        } else if (!slot && !ch.trim()) slot = line;
      }
      // Older cores do not expose fixedAlter. Preserve an existing natural in that case.
      const needsSign = Boolean(n.fixedAlter || already || suffix.includes('~'));
      for (const line of occupied) {
        if (line !== slot || !needsSign) ops.push({ kind: 'set_music_char', line, col, char: ' ', headWidth });
      }
      if (needsSign) {
        if (slot) ops.push({ kind: 'set_music_char', line: slot, col, char: '~', headWidth });
        else {
          const at = Math.min(v.line, ...v.auxAboveLines);
          missing.set(at, [...(missing.get(at) ?? []), col]);
        }
      }
    }
  }
  const nextCaret = { ...caret };
  // Insert at most one new row per voice, bottom up, shifting references on the current text.
  let text = content;
  let done = 0;
  for (const [at, cols] of [...missing].sort(([a],[b]) => b-a)) {
    text = applyTransactionText(text, ops.slice(done));
    done = ops.length;
    ops.push(...buildLineRefShiftOps(splitDocLines(text).lines, at, 1),
      { kind: 'insert_line', line: at, text: ' '.repeat(headWidth) + '||' });
    for (const col of cols) ops.push({ kind: 'set_music_char', line: at, col, char: '~', headWidth });
    if (at <= caret.line) nextCaret.line++;
  }
  return { label: '还原变音', ops, prevCaret: caret, nextCaret };
}

/**
 * Parses the body typed inside numeric-row `<...>` inline grace capture (Decision A4)
 * into a canonical zero-column-distortion pipe directive for the above-aux row:
 *   `<3>`    -> `|g3`   (acciaccatura)
 *   `<32>`   -> `|g32`  (multi-note acciaccatura)
 *   `<3+'>`  -> `|g3+'` (accidental + octave grace)
 *   `<#4>`   -> `|g4+`  (prefix accidental normalized to canonical suffix)
 *   `<b7>`   -> `|g7-`  (prefix flat normalized to canonical suffix)
 *   `<3#4>`  -> `|g34+` (mid-sequence prefix accidental attaches to following note)
 *   `<=3>`   -> `|ga3`  (appoggiatura)
 *   `</21>`  -> `|gp21` (after-grace)
 */
export function parseGraceCaptureInput(body: string): string | null {
  const clean = body.trim();
  if (!clean) return null;
  let prefix = '|g';
  let rest = clean;
  if (rest.startsWith('=')) {
    prefix = '|ga';
    rest = rest.slice(1).trim();
  } else if (rest.startsWith('/')) {
    prefix = '|gp';
    rest = rest.slice(1).trim();
  }
  if (!rest || !/^[1-8+\-~'.*#b]+$/.test(rest)) return null;

  const normAcc = (s: string): string =>
    s.replace(/#/g, '+').replace(/b/g, '-');

  let i = 0;
  const out: string[] = [];
  while (i < rest.length) {
    // Optional prefix accidentals before a degree digit (e.g. #4, b7, ##4, ~4, +4, -7)
    let leadAcc = '';
    while (i < rest.length && (rest[i] === '#' || rest[i] === 'b' || rest[i] === '+' || rest[i] === '-' || rest[i] === '~')) {
      leadAcc += rest[i++];
    }
    if (i >= rest.length || rest[i] < '1' || rest[i] > '8') {
      // Dangling accidental or non-digit with no target degree
      return null;
    }
    const deg = rest[i++];
    let trailAcc = '';
    let trailOct = '';
    while (i < rest.length) {
      const ch = rest[i];
      if (ch === '\'' || ch === '.' || ch === '*') {
        trailOct += ch;
        i++;
        continue;
      }
      if (ch === '+' || ch === '-' || ch === '~') {
        trailAcc += ch;
        i++;
        continue;
      }
      if (ch === '#' || ch === 'b') {
        // If `#`/`b` starts a prefix accidental run directly before the next degree digit (e.g. `3#4`, `3b7`, `3##4`),
        // leave it for the next token; otherwise treat as trailing accidental on the current note (e.g. `4#`).
        let j = i;
        while (j < rest.length && (rest[j] === '#' || rest[j] === 'b')) j++;
        if (j < rest.length && rest[j] >= '1' && rest[j] <= '8') break;
        trailAcc += ch;
        i++;
        continue;
      }
      break;
    }
    out.push(deg + normAcc(leadAcc) + normAcc(trailAcc) + trailOct);
  }
  if (out.length === 0 || out.length > 8) return null;
  return prefix + out.join('');
}

/**
 * Hoists a multi-char ornament / grace directive (e.g. `|g3`, `|ga3`, `|gp21`, `|tr`, `|mord`)
 * onto a free span `[targetCol, targetCol + directive.length)` on `auxAboveLines` of `voiceLine`.
 * If every existing above-aux row has non-space characters or `pipeSpans` colliding with that span,
 * atomically stacks a new blank `||`-aligned above-aux row and shifts all `@lN` references (+1)
 * with ZERO column disruption to the numeric row!
 */
export function buildHoistOrnamentTx(
  text: string,
  voiceLine: number,
  targetCol: number,
  caretCol: number,
  directive: string,
  ast: AstResponse
): Transaction | null {
  const dir = directive.trim();
  if (!dir || targetCol < 0) return null;
  const voice = ast.voices.find((v) => v.line === voiceLine);
  if (!voice) return null;

  const { lines } = splitDocLines(text);
  const headWidth = ast.headWidth > 0 ? ast.headWidth : detectHeadWidth(lines);
  const aboveLines = [...(voice.auxAboveLines ?? [])].sort((a, b) => b - a); // nearest voice first

  const spanFreeOnLine = (ln: number): boolean => {
    for (let c = targetCol; c < targetCol + dir.length; c++) {
      if (isInsidePipeSpan(ast, ln, c)) return false;
      const ch = musicCharAt(lines, ln, c);
      if (ch !== '' && ch !== ' ') return false;
    }
    return true;
  };

  for (const ln of aboveLines) {
    if (spanFreeOnLine(ln)) {
      return {
        label: `上浮装饰音 ${dir} -> L${ln}:C${targetCol}`,
        ops: [
          {
            kind: 'splice_music',
            line: ln,
            start: targetCol,
            deleteCount: dir.length,
            insert: dir,
            headWidth,
          },
        ],
        prevCaret: { line: voiceLine, col: caretCol },
        nextCaret: { line: voiceLine, col: caretCol },
      };
    }
  }

  // Stack a new blank above-aux row above the voice (shifting all @lN refs atomically)
  const insertedAt = aboveLines.length > 0 ? Math.min(...aboveLines) : voiceLine;
  const hasBars = lines.some((l) => l.includes('||'));
  const blankRow = hasBars ? ' '.repeat(headWidth) + '||' : '';
  const ops: DocOp[] = [
    ...buildLineRefShiftOps(lines, insertedAt, +1),
    { kind: 'insert_line', line: insertedAt, text: blankRow },
    {
      kind: 'splice_music',
      line: insertedAt,
      start: targetCol,
      deleteCount: dir.length,
      insert: dir,
      headWidth,
    },
  ];
  return {
    label: `新增上方附加行并写入装饰音 ${dir}`,
    ops,
    prevCaret: { line: voiceLine, col: caretCol },
    nextCaret: { line: voiceLine + 1, col: caretCol },
    autoCreatedAuxLine: insertedAt,
  };
}
