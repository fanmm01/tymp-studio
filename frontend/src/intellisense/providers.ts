import type { AstResponse, InstrumentCatalog } from '../api/types';

export interface CompletionItem {
  id: string;
  label: string;
  insertText: string;
  detail: string;
  badge?: string;
  kind: 'chord' | 'mark' | 'snippet' | 'directive' | 'instrument' | 'ref' | 'voicing';
  priority: number;
  previewMidi?: number[];   // for instant chord audition!
  fretboard?: string;       // 6-char guitar voicing string e.g. "xx0232"
  replaceLen: number;
}

const NOTE_SEMI: Record<string, number> = {
  C: 0, 'C#': 1, Db: 1, bD: 1, D: 2, 'D#': 3, Eb: 3, bE: 3, E: 4,
  F: 5, 'F#': 6, Gb: 6, bG: 6, G: 7, 'G#': 8, Ab: 8, bA: 8, A: 9,
  'A#': 10, Bb: 10, bB: 10, B: 11,
};

const SEMI_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const SEMI_FLAT  = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];

const CHORD_QUALITIES: { suffix: string; label: string; intervals: number[]; desc: string }[] = [
  { suffix: '',      label: '大三',   intervals: [0, 4, 7],     desc: 'Major triad' },
  { suffix: 'm',     label: '小三',   intervals: [0, 3, 7],     desc: 'Minor triad' },
  { suffix: '7',     label: '属七',   intervals: [0, 4, 7, 10], desc: 'Dominant 7th' },
  { suffix: 'maj7',  label: '大七',   intervals: [0, 4, 7, 11], desc: 'Major 7th' },
  { suffix: 'm7',    label: '小七',   intervals: [0, 3, 7, 10], desc: 'Minor 7th' },
  { suffix: 'min',   label: '减三',   intervals: [0, 3, 6],     desc: 'Diminished (min=dim)' },
  { suffix: 'min7',  label: '半减七', intervals: [0, 3, 6, 10], desc: 'Half-diminished ø7 (A6)' },
  { suffix: 'dim7',  label: '半减七', intervals: [0, 3, 6, 10], desc: 'Half-diminished ø7 (A6)' },
  { suffix: 'maj',   label: '增三',   intervals: [0, 4, 8],     desc: 'Augmented (rule §7)' },
  { suffix: 'sus2',  label: '挂二',   intervals: [0, 2, 7],     desc: 'Suspended 2nd' },
  { suffix: 'sus4',  label: '挂四',   intervals: [0, 5, 7],     desc: 'Suspended 4th' },
  { suffix: 'add9',  label: '加九',   intervals: [0, 4, 7, 14], desc: 'Add 9' },
  { suffix: '6',     label: '大六',   intervals: [0, 4, 7, 9],  desc: 'Major 6th' },
  { suffix: '9',     label: '属九',   intervals: [0, 4, 7, 10, 14], desc: 'Dominant 9th' },
  { suffix: 'm7b5',  label: '半减七', intervals: [0, 3, 6, 10], desc: 'Half-diminished' },
];

const INVERSIONS = [
  { s: '_6',  d: '第一转位（三音作低音）' },
  { s: '_46', d: '第二转位（五音作低音）' },
  { s: '_56', d: '七和弦一转（三音低音）' },
  { s: '_34', d: '七和弦二转（五音低音）' },
  { s: '_2',  d: '七和弦三转（七音低音）' },
];

const COMMON_VOICINGS: { name: string; frets: string }[] = [
  { name: 'C', frets: 'x32010' }, { name: 'G', frets: '320003' },
  { name: 'D', frets: 'xx0232' }, { name: 'A', frets: 'x02220' },
  { name: 'E', frets: '022100' }, { name: 'F', frets: '133211' },
  { name: 'Am', frets: 'x02210' }, { name: 'Em', frets: '022000' },
  { name: 'Dm', frets: 'xx0231' }, { name: 'Bm', frets: 'x24432' },
  { name: 'F#m', frets: '244222' }, { name: 'Bb', frets: 'x13331' },
  { name: 'G7', frets: '320001' }, { name: 'Am7', frets: 'x02010' },
];

const DIRECTIVES: { tok: string; detail: string; badge: string }[] = [
  { tok: '|4/4', detail: '4/4 拍（每小节 16 列，中途改拍号）', badge: '拍号' },
  { tok: '|3/4', detail: '3/4 拍（每小节 12 列，中途改拍号）', badge: '拍号' },
  { tok: '|2/4', detail: '2/4 拍（每小节 8 列，中途改拍号）', badge: '拍号' },
  { tok: '|6/4', detail: '6/4 拍（每小节 24 列，中途改拍号）', badge: '拍号' },
  { tok: '|5/4', detail: '5/4 拍（每小节 20 列，不规则拍号）', badge: '拍号' },
  { tok: '|7/8', detail: '7/8 拍（每小节 14 列，如《天堂漫游舞》）', badge: '拍号' },
  { tok: '|6/8', detail: '6/8 拍（每小节 12 列，复二拍子）', badge: '拍号' },
  { tok: '|3/8', detail: '3/8 拍（每小节 6 列）', badge: '拍号' },
  { tok: '|5/8', detail: '5/8 拍（每小节 10 列，不规则拍号）', badge: '拍号' },
  { tok: '|9/8', detail: '9/8 拍（每小节 18 列，复三拍子）', badge: '拍号' },
  { tok: '|12/8', detail: '12/8 拍（每小节 24 列，复四拍子）', badge: '拍号' },
  { tok: '|2/2', detail: '2/2 拍（每小节 16 列，二二拍）', badge: '拍号' },
  { tok: '|=C', detail: 'C 大调', badge: '调号' },
  { tok: '|=G', detail: 'G 大调 (1♯)', badge: '调号' },
  { tok: '|=D', detail: 'D 大调 (2♯)', badge: '调号' },
  { tok: '|=F', detail: 'F 大调 (1♭)', badge: '调号' },
  { tok: '|=Am', detail: 'A 小调', badge: '调号' },
  { tok: '|=#Fm~', detail: 'F# 小调（和弦不跟随转调）', badge: '调号' },
  { tok: '|@[7-3-6-]', detail: '增量固定变音（降 7/3/6）', badge: '变音' },
  { tok: '|@[0]', detail: '清空全部固定变音', badge: '变音' },
  { tok: '|vb120', detail: '绝对速度 120 BPM', badge: '速度' },
  { tok: '|vi-', detail: '渐慢 (rit.)', badge: '速度' },
  { tok: '|vi+', detail: '渐快 (accel.)', badge: '速度' },
  { tok: '|ve', detail: '结束变速，保持当前速度', badge: '速度' },
  { tok: '|vr', detail: '结束变速，回到原速 (A tempo)', badge: '速度' },
  { tok: '|vt', detail: '自由延音号 (fermata)', badge: '延音' },
  { tok: '|。', detail: '自由延音号 (fermata)', badge: '延音' },
  { tok: '|s1', detail: 'pppp（力度 1/10）', badge: '力度' },
  { tok: '|s2', detail: 'ppp（力度 2/10）', badge: '力度' },
  { tok: '|s3', detail: 'pp（力度 3/10）', badge: '力度' },
  { tok: '|s4', detail: 'p（力度 4/10）', badge: '力度' },
  { tok: '|s5', detail: 'mp（默认力度 5/10）', badge: '力度' },
  { tok: '|s6', detail: 'mf（力度 6/10）', badge: '力度' },
  { tok: '|s7', detail: 'f（力度 7/10）', badge: '力度' },
  { tok: '|s8', detail: 'ff（力度 8/10）', badge: '力度' },
  { tok: '|s9', detail: 'fff（力度 9/10）', badge: '力度' },
  { tok: '|s10', detail: 'ffff（力度 10/10）', badge: '力度' },
  { tok: '|si+', detail: '渐强 (crescendo)', badge: '力度' },
  { tok: '|si-', detail: '渐弱 (diminuendo)', badge: '力度' },
  { tok: '|sr', detail: '结束渐强/弱并回到原力度', badge: '力度' },
  { tok: '|se', detail: '结束渐强/弱并维持现力度', badge: '力度' },
];

const MARK_SNIPPETS: { label: string; insert: string; detail: string; badge: string }[] = [
  { label: 'X&r"1_{35}_{35}_"', insert: 'X&r"1_{35}_{35}_"', detail: '⑤ 和弦相对 · 柱式伴奏织体', badge: '模板' },
  { label: 'Y&r"1_3_5_3_8_3_5_3_"', insert: 'Y&r"1_3_5_3_8_3_5_3_"', detail: '⑤ 和弦相对 · 分解琶音', badge: '模板' },
  { label: 'Z&r"1_{5(7/8)}_{5(7/8)}_"', insert: 'Z&r"1_{5(7/8)}_{5(7/8)}_"', detail: '⑤ 含 (7/8) 条件七音', badge: '模板' },
  { label: 'P(V)&r"V_{35}_"', insert: 'P(V)&r"V_{35}_"', detail: '⑤ 参数化标记（V 为绝对唱名）', badge: '模板' },
  { label: 'x~{135}', insert: 'x~{135}', detail: '① 瞬时单刻和弦', badge: '模板' },
  { label: 'H&"1_2_3_"@[3-]', insert: 'H&"1_2_3_"@[3-]', detail: '② 带标记级固定变音', badge: '模板' },
  { label: 'S&"fedcba"', insert: 'S&"fedcba"', detail: '③ 吉他六弦指弹节奏型', badge: '吉他' },
  { label: 'K&g"123456"', insert: 'K&g"123456"', detail: '⑥ 吉他把位表注', badge: '吉他' },
];

/** Returns diatonic chord tokens for the given key signature (`fifths`, `isMinor`). */
export function diatonicChordsForKey(fifths: number, isMinor: boolean): Set<string> {
  const names = fifths < 0 ? SEMI_FLAT : SEMI_SHARP;
  const rootSemi = (((fifths * 7) % 12) + 12) % 12;
  const scale = isMinor ? [0, 2, 3, 5, 7, 8, 10] : [0, 2, 4, 5, 7, 9, 11];
  const quals = isMinor
    ? ['m', 'min', '', 'm', 'm', '', '']
    : ['', 'm', 'm', '', '', 'm', 'min'];
  const q7 = isMinor
    ? ['m7', 'min7', 'maj7', 'm7', '7', 'maj7', '7']
    : ['maj7', 'm7', 'm7', 'maj7', '7', 'm7', 'min7'];
  const set = new Set<string>();
  for (let i = 0; i < 7; i++) {
    const r = names[(rootSemi + scale[i]) % 12];
    set.add(r + quals[i]);
    set.add(r + q7[i]);
  }
  return set;
}

export function isValidParallelM(m: number): boolean {
  const a = Math.abs(m);
  if (a < 3) return false;
  const r = a % 7;
  return r === 3 || r === 4 || r === 5 || r === 6 || r === 1; // 7n + {3,4,5,6,8}
}

export function getCompletions(params: {
  lineText: string;
  musicText: string;
  col: number;
  lineNo: number;
  role: string;
  scopeId?: string;
  ast: AstResponse | null;
  instruments: InstrumentCatalog | null;
}): CompletionItem[] {
  const { musicText, col, role, scopeId, ast, instruments } = params;
  const before = musicText.slice(0, col);
  const tokMatch = before.match(/([^\s]+)$/);
  const rawTok = tokMatch ? tokMatch[1] : '';
  const lastPipeIdx = rawTok.lastIndexOf('|');
  const isContiguousPipe =
    lastPipeIdx >= 0 &&
    !(lastPipeIdx > 0 && rawTok[lastPipeIdx - 1] === '@') &&
    !(rawTok.startsWith('*l') && lastPipeIdx <= 3);
  const tok = isContiguousPipe ? rawTok.slice(lastPipeIdx) : rawTok;
  const items: CompletionItem[] = [];

  // 1) @lN line copy & ^±M parallel harmony
  const refM = tok.match(/^@l(\d*)\^?([+-]?\d*)$/);
  if (refM && ast) {
    if (tok.includes('^')) {
      const base = tok.slice(0, tok.indexOf('^') + 1);
      for (const deg of ['+3', '-3', '+4', '-4', '+5', '-5', '+6', '-6', '+8', '-8']) {
        const label = base + deg;
        if (label.startsWith(tok)) {
          items.push({
            id: 'refdeg-' + deg,
            label,
            insertText: label,
            detail: `单声部平行 ${deg} 度（符合 7n+{3,4,5,6,8}）`,
            badge: '和声',
            kind: 'ref',
            priority: 100 - Math.abs(parseInt(deg, 10)),
            replaceLen: tok.length,
          });
        }
      }
      return items;
    }
    for (const v of ast.voices) {
      const label = `@l${v.line}`;
      if (!label.startsWith(tok)) continue;
      const preview = v.notes
        .filter((n) => !n.isRest && !n.isChord)
        .slice(0, 6)
        .map((n) => `${n.degree || n.step}`)
        .join(' ');
      items.push({
        id: 'ref-' + v.line,
        label,
        insertText: label,
        detail: `${v.nameZh || v.nameEn || v.id} (${preview || '空'})`,
        badge: `L${v.line}`,
        kind: 'ref',
        priority: 90,
        replaceLen: tok.length,
      });
    }
    return items.slice(0, 16);
  }

  // 2) `|` directions & metadata
  if (tok.startsWith('|')) {
    const low = tok.toLowerCase();
    for (const d of DIRECTIVES) {
      if (d.tok.toLowerCase().startsWith(low)) {
        items.push({
          id: 'dir-' + d.tok,
          label: d.tok,
          insertText: d.tok,
          detail: d.detail,
          badge: d.badge,
          kind: 'directive',
          priority: 85,
          replaceLen: tok.length,
        });
      }
    }
    return items.slice(0, 18);
  }

  // 3) Guitar voicing `{D/xx0232}` in group_head / aux
  if (tok.startsWith('{') && (role === 'group_head' || role === 'group_tail' || role === 'aux')) {
    const q = tok.slice(1).toLowerCase();
    for (const v of COMMON_VOICINGS) {
      if (v.name.toLowerCase().startsWith(q)) {
        const s = `{${v.name}/${v.frets}}`;
        items.push({
          id: 'voic-' + v.name,
          label: s,
          insertText: s,
          detail: `吉他把位 ${v.name} (${v.frets})`,
          badge: '把位',
          kind: 'voicing',
          fretboard: v.frets,
          priority: 88,
          replaceLen: tok.length,
        });
      }
    }
    return items;
  }

  // 4) Chord line completion (with diatonic sorting & instant audition MIDI!)
  if (role === 'chord') {
    const seg = ast?.timeSegs?.[0];
    const fifths = seg?.fifths ?? 0;
    const isMinor = seg?.isMinor ?? false;
    const diatonic = diatonicChordsForKey(fifths, isMinor);
    const noteNames = fifths < 0 ? SEMI_FLAT : SEMI_SHARP;

    // Inversion suffix mode (e.g. "Dm_")
    const invIdx = tok.indexOf('_');
    if (invIdx > 0) {
      const base = tok.slice(0, invIdx);
      for (const inv of INVERSIONS) {
        const full = base + inv.s;
        if (full.startsWith(tok)) {
          items.push({
            id: 'inv-' + full,
            label: full,
            insertText: full,
            detail: inv.d,
            badge: '转位',
            kind: 'chord',
            priority: 95,
            replaceLen: tok.length,
          });
        }
      }
      return items;
    }

    const roots = fifths < 0
      ? ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B']
      : ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'Bb', 'B'];
    const low = tok.toLowerCase();
    for (const r of roots) {
      const semi = NOTE_SEMI[r] ?? 0;
      for (const q of CHORD_QUALITIES) {
        const label = r + q.suffix;
        if (low && !label.toLowerCase().startsWith(low)) continue;
        const isDiat = diatonic.has(label);
        const tones = q.intervals.map((iv) => noteNames[(semi + iv) % 12]).join(' - ');
        const midi = q.intervals.map((iv) => 48 + semi + iv);
        items.push({
          id: 'chd-' + label,
          label,
          insertText: label,
          detail: `${q.label} · ${tones}`,
          badge: isDiat ? '顺阶' : undefined,
          kind: 'chord',
          priority: (isDiat ? 120 : 60) - q.suffix.length,
          previewMidi: midi,
          replaceLen: tok.length,
        });
      }
    }
    items.sort((a, b) => b.priority - a.priority || a.label.localeCompare(b.label));
    return items.slice(0, 20);
  }

  // 5) Group head: mark definition snippet templates
  if (role === 'group_head' || role === 'group_tail') {
    for (const sn of MARK_SNIPPETS) {
      if (!tok || sn.label.toLowerCase().includes(tok.toLowerCase())) {
        items.push({
          id: 'snip-' + sn.label,
          label: sn.label,
          insertText: sn.insert,
          detail: sn.detail,
          badge: sn.badge,
          kind: 'snippet',
          priority: 80,
          replaceLen: tok.length,
        });
      }
    }
    for (const d of DIRECTIVES.slice(0, 12)) {
      if (!tok || d.tok.toLowerCase().includes(tok.toLowerCase())) {
        items.push({
          id: 'hdir-' + d.tok,
          label: d.tok,
          insertText: d.tok,
          detail: d.detail,
          badge: d.badge,
          kind: 'directive',
          priority: 70,
          replaceLen: tok.length,
        });
      }
    }
    return items.slice(0, 18);
  }

  // 6) Numeric line: defined marks (scoped first, then global) + @l shortcut
  if (ast && (role === 'numeric' || role === 'blank')) {
    const low = tok.toLowerCase();
    // Deduplicate marks favoring instrument-local scope
    const seen = new Set<string>();
    const sorted = [...ast.marks].sort((a, b) => {
      const al = scopeId && a.scopeId === scopeId ? 1 : 0;
      const bl = scopeId && b.scopeId === scopeId ? 1 : 0;
      return bl - al;
    });
    for (const m of sorted) {
      if (m.scopeId && scopeId && m.scopeId !== scopeId) continue;
      const key = `${m.name}:${m.param}:${m.scopeId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const label = m.param ? `${m.name}(${m.param})` : m.name;
      if (low && !label.toLowerCase().startsWith(low)) continue;
      const isLocal = Boolean(m.scopeId && m.scopeId === scopeId);
      items.push({
        id: 'mk-' + key,
        label,
        insertText: m.param ? `${m.name}(1)` : m.name,
        detail: `${m.chordRelative ? '&r ' : m.voicingG ? '&g ' : ''}"${m.content}"`,
        badge: isLocal ? `[${m.scopeId} 局部]` : '全局',
        kind: 'mark',
        priority: isLocal ? 110 : 90,
        replaceLen: tok.length,
      });
    }
    if (!low || '@l'.startsWith(low)) {
      items.push({
        id: 'hint-copy',
        label: '@l',
        insertText: '@l',
        detail: '行复制 / 平行和声（输入行号）',
        badge: '复制',
        kind: 'ref',
        priority: 50,
        replaceLen: tok.length,
      });
    }
  }

  // 7) Instrument prototypes when searching with `*`
  if (instruments && tok.startsWith('*') && !tok.startsWith('*l')) {
    const q = tok.slice(1).toLowerCase();
    for (const p of instruments.prototypes) {
      const hay = `${p.id} ${p.name} ${p.chinese}`.toLowerCase();
      if (q && !hay.includes(q)) continue;
      items.push({
        id: 'inst-' + p.id,
        label: `*${p.id}<${p.name}$${p.program}`,
        insertText: `*${p.id}<${p.name}$${p.program}`,
        detail: `${p.chinese} · 谱号 ${p.clef}${p.transpose ? ` · 移调 ${p.transpose}` : ''}`,
        badge: `GM ${p.program}`,
        kind: 'instrument',
        priority: p.id.toLowerCase().startsWith(q) ? 105 : 75,
        replaceLen: tok.length,
      });
    }
  }

  return items.slice(0, 18);
}

/** Renders a crisp inline SVG 6-string guitar fretboard diagram for e.g. "xx0232". */
export function buildFretboardSvgData(frets: string): {
  strings: ('x' | number)[];
  baseFret: number;
} {
  const parsed: ('x' | number)[] = [];
  for (let i = 0; i < 6; i++) {
    const ch = (frets[i] ?? 'x').toLowerCase();
    if (ch === 'x') parsed.push('x');
    else {
      const n = parseInt(ch, 16);
      parsed.push(Number.isNaN(n) ? 'x' : n);
    }
  }
  const nums = parsed.filter((v): v is number => typeof v === 'number' && v > 0);
  const maxF = nums.length ? Math.max(...nums) : 4;
  const minF = nums.length ? Math.min(...nums) : 1;
  const baseFret = maxF <= 5 ? 1 : minF;
  return { strings: parsed, baseFret };
}
