import type { AstResponse, InstrumentCatalog } from '../api/types';
import {
  CHORD_CATALOG,
  CHORD_INVERSIONS,
  CHORD_ROOTS_FLAT,
  CHORD_ROOTS_SHARP,
  COMMON_GUITAR_VOICINGS,
  SEMI_FLAT,
  SEMI_SHARP,
  parseChordToken,
  parsePitchClassPrefix,
} from '../editor/chordCatalog';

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
  { tok: '|=C', detail: 'C 大调 (0)', badge: '调号' },
  { tok: '|=G', detail: 'G 大调 (1♯)', badge: '调号' },
  { tok: '|=D', detail: 'D 大调 (2♯)', badge: '调号' },
  { tok: '|=A', detail: 'A 大调 (3♯)', badge: '调号' },
  { tok: '|=E', detail: 'E 大调 (4♯)', badge: '调号' },
  { tok: '|=B', detail: 'B 大调 (5♯)', badge: '调号' },
  { tok: '|=#F', detail: '♯F 大调 (6♯)', badge: '调号' },
  { tok: '|=F', detail: 'F 大调 (1♭)', badge: '调号' },
  { tok: '|=bB', detail: '♭B 大调 (2♭ · 也支持 |=Bb / |=-B)', badge: '调号' },
  { tok: '|=bE', detail: '♭E 大调 (3♭ · 也支持 |=Eb / |=-E)', badge: '调号' },
  { tok: '|=bA', detail: '♭A 大调 (4♭ · 也支持 |=Ab / |=-A / |=♭A)', badge: '调号' },
  { tok: '|=Ab', detail: '♭A 大调 (4♭ · 后置降号写法)', badge: '调号' },
  { tok: '|=bD', detail: '♭D 大调 (5♭ · 也支持 |=Db)', badge: '调号' },
  { tok: '|=bG', detail: '♭G 大调 (6♭ · 也支持 |=Gb)', badge: '调号' },
  { tok: '|=Am', detail: 'a 小调 (0)', badge: '调号' },
  { tok: '|=Em', detail: 'e 小调 (1♯)', badge: '调号' },
  { tok: '|=Bm', detail: 'b 小调 (2♯)', badge: '调号' },
  { tok: '|=#Fm', detail: '♯f 小调 (3♯)', badge: '调号' },
  { tok: '|=#Cm', detail: '♯c 小调 (4♯)', badge: '调号' },
  { tok: '|=#Gm', detail: '♯g 小调 (5♯)', badge: '调号' },
  { tok: '|=Dm', detail: 'd 小调 (1♭)', badge: '调号' },
  { tok: '|=Gm', detail: 'g 小调 (2♭)', badge: '调号' },
  { tok: '|=Cm', detail: 'c 小调 (3♭)', badge: '调号' },
  { tok: '|=Fm', detail: 'f 小调 (4♭)', badge: '调号' },
  { tok: '|=bBm', detail: '♭b 小调 (5♭)', badge: '调号' },
  { tok: '|=#Fm~', detail: '♯f 小调（~ 和弦不跟随转调）', badge: '调号' },
  { tok: '|@[7-3-6-]', detail: '增量固定变音（降 7/3/6）', badge: '变音' },
  { tok: '|@[0]', detail: '清空全部固定变音', badge: '变音' },
  { tok: '|vb120', detail: '绝对速度 ♩=120（任意拍号恒为四分音符）', badge: '速度' },
  { tok: '|vbr100', detail: '拍号联动速度（3/8倍数拍为附点四分 ♩.=100，其余为四分 ♩=100）', badge: '速度' },
  { tok: '|vs1-2', detail: '比例变速 1:2（前1拍=后2拍，四分BPM ×2）', badge: '速度' },
  { tok: '|vs2-1', detail: '比例变速 2:1（前2拍=后1拍，四分BPM ÷2）', badge: '速度' },
  { tok: '|vs2-3', detail: '比例变速 2:3（前2拍=后3拍，四分BPM ×3/2）', badge: '速度' },
  { tok: '|vs3-2', detail: '比例变速 3:2（前3拍=后2拍，四分BPM ×2/3）', badge: '速度' },
  { tok: '|vs6-4', detail: '比例变速 6:4（前6拍=后4拍，四分BPM ×4/6）', badge: '速度' },
  { tok: '|vs4-3', detail: '比例变速 4:3（前4拍=后3拍，四分BPM ×3/4）', badge: '速度' },
  { tok: '|rit', detail: '渐慢 (ritardando，平滑减速至 |ve / |vr / |a tempo)', badge: '速度' },
  { tok: '|rall', detail: '渐慢 (rallentando，平滑减速)', badge: '速度' },
  { tok: '|accel', detail: '渐快 (accelerando，平滑加速)', badge: '速度' },
  { tok: '|vi-', detail: '渐慢 (rit. 同义缩写)', badge: '速度' },
  { tok: '|vi+', detail: '渐快 (accel. 同义缩写)', badge: '速度' },
  { tok: '|ve', detail: '结束渐变速，锁定保持当前已到达速度', badge: '速度' },
  { tok: '|vr', detail: '结束渐变速，立即恢复原速 (A tempo)', badge: '速度' },
  { tok: '|a tempo', detail: '恢复原速 (A tempo，同 |vr)', badge: '速度' },
  { tok: '|vt', detail: '自由延音号 (fermata · 拖长约 1.65×)', badge: '延音' },
  { tok: '|。', detail: '自由延音号 (fermata · 拖长约 1.65×)', badge: '延音' },
  { tok: '|g3', detail: '短倚音 (acciaccatura · 也可在数字行直接键入 <3> 自动上浮)', badge: '装饰音' },
  { tok: '|g32', detail: '复倚音 (多音短倚音 · 如 |g32 或键入 <32>)', badge: '装饰音' },
  { tok: '|ga3', detail: '长倚音 (appoggiatura · 借主音约 1/2 时值 · 键入 <=3>)', badge: '装饰音' },
  { tok: '|gp21', detail: '后倚音 (after-grace · 附于主音末尾 · 键入 </21>)', badge: '装饰音' },
  { tok: '|tr', detail: '颤音 (trill · 与上方二度快速交替)', badge: '装饰音' },
  { tok: '|tr+', detail: '升半音上方颤音 (tr♯)', badge: '装饰音' },
  { tok: '|tr-', detail: '降半音上方颤音 (tr♭)', badge: '装饰音' },
  { tok: '|mord', detail: '上波音 (mordent · 主-上-主)', badge: '装饰音' },
  { tok: '|imord', detail: '下波音 (inverted mordent · 主-下-主)', badge: '装饰音' },
  { tok: '|turn', detail: '顺回音 (turn · 上-主-下-主)', badge: '装饰音' },
  { tok: '|iturn', detail: '逆回音 (inverted turn · 下-主-上-主)', badge: '装饰音' },
  { tok: '|arp', detail: '上行琶音 (arpeggio up)', badge: '装饰音' },
  { tok: '|arpv', detail: '下行琶音 (arpeggio down)', badge: '装饰音' },
  { tok: '|gliss', detail: '滑音 (glissando 至下一音)', badge: '装饰音' },
  { tok: '|stac', detail: '跳音 / 断音 (staccato · 约 50% 时值)', badge: '奏法' },
  { tok: '|ten', detail: '保持音 (tenuto · 满时值)', badge: '奏法' },
  { tok: '|acc', detail: '重音 (accent · 力度增强)', badge: '奏法' },
  { tok: '|marc', detail: '强重音 (marcato)', badge: '奏法' },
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

  if (role === 'numeric' && /^%{1,2}$/.test(tok)) {
    items.push({ id: 'hold-in-tuplet', label: tok + '_', insertText: tok + '_', replaceLen: tok.length,
      detail: '延续前音一份连音时值，例如 7 %_65', kind: 'snippet', priority: 90 });
  }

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
    for (const v of COMMON_GUITAR_VOICINGS) {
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

  // 4) Chord line completion (52+ chord qualities, /Bass slash chords, _inversions, diatonic sorting & live MIDI audition!)
  if (role === 'chord') {
    const seg = ast?.timeSegs?.[0];
    const fifths = seg?.fifths ?? 0;
    const isMinor = seg?.isMinor ?? false;
    const preferFlat = fifths < 0;
    const diatonic = diatonicChordsForKey(fifths, isMinor);
    const noteNames = preferFlat ? SEMI_FLAT : SEMI_SHARP;
    const roots = preferFlat ? CHORD_ROOTS_FLAT : CHORD_ROOTS_SHARP;

    // 4a) Inversion suffix mode (e.g. "Dm_")
    const invIdx = tok.indexOf('_');
    if (invIdx > 0) {
      const base = tok.slice(0, invIdx);
      for (const inv of CHORD_INVERSIONS) {
        const full = base + inv.s;
        if (full.startsWith(tok)) {
          const parsed = parseChordToken(full, preferFlat);
          items.push({
            id: 'inv-' + full,
            label: full,
            insertText: full,
            detail: parsed ? `${inv.d} · ${parsed.toneNames.join(' - ')}` : inv.d,
            badge: '转位',
            kind: 'chord',
            priority: 95,
            previewMidi: parsed?.midi,
            replaceLen: tok.length,
          });
        }
      }
      return items;
    }

    // 4b) Slash bass completion mode (e.g. "C/", "Am7/G", "D/F#", "C6/9/")
    const slashIdx = tok.lastIndexOf('/');
    const looksLikeSixNinePartial = slashIdx > 0 && tok[slashIdx - 1] === '6' && (tok.slice(slashIdx) === '/' || tok.slice(slashIdx) === '/9');
    if (slashIdx > 0) {
      const base = tok.slice(0, slashIdx);
      const bassQuery = tok.slice(slashIdx + 1).toLowerCase();
      const baseParsed = parseChordToken(base, preferFlat);
      if (baseParsed) {
        if (looksLikeSixNinePartial && (baseParsed.quality === '6' || baseParsed.quality === 'm6')) {
          const sixNine = parseChordToken(`${base}/9`, preferFlat);
          if (sixNine) {
            items.push({
              id: 'chd-' + sixNine.raw,
              label: sixNine.raw,
              insertText: sixNine.raw,
              detail: `${sixNine.spec.label} · ${sixNine.toneNames.join(' - ')}`,
              badge: '六九',
              kind: 'chord',
              priority: 140,
              previewMidi: sixNine.midi,
              replaceLen: tok.length,
            });
          }
        }
        const chordToneSemis = new Set(baseParsed.spec.intervals.map((iv) => (baseParsed.rootSemi + iv) % 12));
        for (const br of roots) {
          if (bassQuery && !br.toLowerCase().startsWith(bassQuery)) continue;
          const full = `${base}/${br}`;
          const parsed = parseChordToken(full, preferFlat);
          if (!parsed) continue;
          const isChordTone = parsed.slashBassSemi !== undefined && chordToneSemis.has(parsed.slashBassSemi) && parsed.slashBassSemi !== baseParsed.rootSemi;
          items.push({
            id: 'slash-' + full,
            label: full,
            insertText: full,
            detail: `斜杠低音 ${br} · ${parsed.toneNames.join(' - ')}`,
            badge: isChordTone ? '转位低音' : '斜杠',
            kind: 'chord',
            priority: isChordTone ? 115 : 85,
            previewMidi: parsed.midi,
            replaceLen: tok.length,
          });
        }
        if (items.length > 0) {
          items.sort((a, b) => b.priority - a.priority || a.label.localeCompare(b.label));
          return items.slice(0, 20);
        }
      }
    }

    // 4c) Root + comprehensive quality & alias completion
    const low = tok.toLowerCase();
    const typedRoot = parsePitchClassPrefix(tok);
    const candidateRoots: string[] = typedRoot ? [tok.slice(0, typedRoot.len)] : [...roots];
    const seen = new Set<string>();

    for (const r of candidateRoots) {
      const rp = parsePitchClassPrefix(r);
      if (!rp) continue;
      for (const spec of CHORD_CATALOG) {
        const variants = [spec.suffix, ...(spec.aliases ?? [])];
        for (let vi = 0; vi < variants.length; vi++) {
          const sfx = variants[vi];
          const isAlias = vi > 0;
          const label = r + sfx;
          if (seen.has(label)) continue;
          // Only surface aliases when the user explicitly typed a prefix matching them
          if (isAlias && (!low || !label.toLowerCase().startsWith(low))) continue;
          if (low && !label.toLowerCase().startsWith(low)) continue;
          seen.add(label);
          const isDiat = diatonic.has(label);
          const tones = spec.intervals.map((iv) => noteNames[(rp.semi + iv) % 12]).join(' - ');
          const midi = spec.intervals.map((iv) => 48 + rp.semi + iv);
          const commonBoost = spec.common ? 24 : 0;
          const aliasPenalty = isAlias ? -12 : 0;
          const exactBoost = label.toLowerCase() === low ? 40 : 0;
          items.push({
            id: 'chd-' + label,
            label,
            insertText: label,
            detail: `${spec.label} · ${tones}`,
            badge: isDiat ? '顺阶' : isAlias ? '别名' : undefined,
            kind: 'chord',
            priority: (isDiat ? 120 : 60) + commonBoost + aliasPenalty + exactBoost - sfx.length,
            previewMidi: midi,
            replaceLen: tok.length,
          });
        }
      }
    }
    items.sort((a, b) => b.priority - a.priority || a.label.localeCompare(b.label));
    return items.slice(0, 24);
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
