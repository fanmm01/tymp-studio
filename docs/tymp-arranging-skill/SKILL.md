---
name: tymp-arranging
description: >-
  Authoritative workflow, syntax guardrails, and verification checklist for
  composing, arranging, harmonizing, auditing, aligning lyrics, and patching
  `.tymp` text music scores—both inside Tymp Studio (via built-in `tymp_*` MCP
  tools) and in standalone Antigravity / `agy` sessions. Use whenever reading,
  editing, reviewing, or generating `.tymp` scores.
---

# Tymp `.tymp` AI Arranging Skill

Use this skill whenever assisting with `.tymp` music scores inside Tymp Studio or standalone CLI/IDE sessions. For deep specification details not summarized below, consult [docs_rule.md](../../docs_rule.md) (or call `tymp_get_rule` when MCP is attached).

## 1. Mandatory Tool Workflow

### Mode A: Inside Tymp Studio (`tymp_*` MCP tools attached)
1. **`tymp_get_score_summary(path)`** — Inspect works, `headWidth`, meter/key segments, voice line numbers, marks, existing diagnostics, and whether the score comes from the user's `unsaved-draft` or `disk`.
2. **`tymp_read_region(path, startLine, endLine)`** — Read exact source lines around the target measure/voice before proposing any change. Never guess line numbers or `||` column widths.
3. **`tymp_get_rule(section?, query?)`** — Query the embedded authoritative `docs_rule.md` specification (TOC with empty args, exact section such as `"4.3"`, `"7"`, `"B"`, or keyword query such as `"&r"`, `"@lN"`, `"min7"`).
4. **`tymp_list_instruments(query?)`** — Look up canonical instrument prototype IDs (`instruments.h`) before adding accompaniment tracks.
5. **`tymp_validate(content?, path?)`** — Pre-check candidate `.tymp` text or the active score against the pure C99 AST parser and inspect `diagnostics` without mutating disk or staging a proposal.
6. **Apply edits safely**:
   - **Preferred (partial edit / large scores)**: **`tymp_patch_lines(path, startLine, endLine, newText, explanation, expectedOldText?, applyDirect?)`** — 1-based inclusive replacement (`endLine = startLine - 1` for pure insertion). Always supply `expectedOldText` on non-empty replacements to guard against line drift. If line count changes, inspect the returned `@lN` reference warning.
   - **Full-score rewrite / new score**: `tymp_propose_patch` (`patch-review` staging) or `tymp_apply_patch_direct` (`workspace-auto` / `host-unrestricted` only).
   - **Structural insertions / meter changes**: `tymp_apply_maintenance` (`add-group`, `remeter`, `add-accomp`, `add-harmony`) automatically renumbers `@lN` / `@lN^±M` references.

### Mode B: Standalone Antigravity / `agy` Session (No MCP attached)
1. Read the target `.tymp` lines directly to confirm exact `||` column alignment, active key/meter/tempo, and 1-based line numbers (for `@lN`).
2. Look up unfamiliar syntax in [docs_rule.md](../../docs_rule.md) instead of guessing.
3. Make minimal, aligned edits preserving `||` column alignment and updating any shifted `@lN` references when inserting or deleting lines.

## 2. Critical `.tymp` Syntax Rules

- **Grid & alignment (§1.2–1.3)**: Keep `||` strictly aligned with the group header. **1 column = 1/16 note**; columns per measure = `16 * beats / beatType` (`4/4` = 16, `3/4` = 12, `6/8` = 12, `7/8` = 14).
- **Dynamic row roles (§1.4)**: Between 1st and 2nd `#timestamp:` = melody/harmony zone (1st numeric line = lead melody); between 2nd `#timestamp:` and `}` = accompaniment zone.
- **Tempo & contiguous `|` directives (§2.3–2.4, v1.1)**:
  - Tempo marks (`|vb120`, decimals such as `|vb120.000000`, `|rit.`, `|ve`, `|vr`) belong **only** in group headers/footers and persist across mid-score meter changes (`|4/4` → `|7/8` does NOT reset tempo).
  - Multiple `|`-prefixed directives may be written consecutively without spaces (e.g., `{ |4/4|=G|vb120 }`, `|7/8|vb140|s7`, `|mp|vb132|@[3-6-]`, `}|s3|rit.`). In `{ ... }` headers they apply at section start; in the music area (`||` right) each takes effect at its own `|` column.
- **2-bar single-note sustain cap (§4.1, v1.1)**: Every pitched note (single digit, absolute pitch, chord block, single-instant mark chord, and tuplet tail) sustains until the next event, capped at **2 full measures** (32 cols in `4/4`, 24 cols in `3/4` or `6/8`; summed accurately across meter changes), then auto-rests. Rests `0` and multi-unit repeating marks are exempt.
- **Octaves & §11 lookup (§3.2, §4.2–4.3)**: Header `>4` is the scientific octave of the **first note** (`C4` = middle C). Inside the music area, `'`, `*` (up octave), `.` (down octave), `+` (sharp), `-` (flat), `～` (natural) are **suffixes** occupying the next column. Prefer writing suffixes on adjacent aux rows (stacking extra aux rows if needed) rather than placing them inline to the right of digits and crowding beat slots.
- **Single-`%` tuplet hard ceiling (§4.1)**: Single `%` spans at most 8 columns (`[c0, c0+8)`, only for 5–7 contiguous notes forming a 2-beat 5/6/7-tuplet; `<5` notes are strictly capped at 4 columns `[c0, c0+4)`). Slot 9 (`c0+8`) NEVER belongs to the tuplet (e.g. `%17-6-543-` = 5-tuplet `%17-6-54` + standalone `3-`); put dense tuplet accidentals/octaves on an adjacent aux row at the note's column.
- **Aux row direction & dual-aux layout (§1.4, §6.2–6.3)**: Vocal parts default to a **4-row layout** (`above-aux / numeric / below-aux / lyrics`). Any aux row bounded below by a lyric row, `#timestamp:`, chord row, or `}` (with no numeric row below before the barrier) is a **dedicated below-aux row** where bare single symbols (`.` `'` `*` `+` `-` `~`) directly target the numeric row above (recommended: octaves above, accidentals below). Between two lyricless numeric rows with no barrier, bare symbols ALWAYS target the numeric row below; downward targeting there still requires `\` (`\@[...]`, `\ ... \`). Above-aux rows can stack upward with identical semantics. Spaces inside aux segments are written as `/`.
- **Chord quality quirks (§7)**:
  - Major triad = bare root (`C`, `F`, `bB`). **`Cmaj` is AUGMENTED** (`Cmaj7` is still major 7th)!
  - Minor triad = `Am`, `Dm`. **`Amin` is DIMINISHED (`dim`)**!
  - Minor 7th = `Am7`, `Dm7`. **`min7` and `dim7` are BOTH HALF-DIMINISHED (`m7b5`)**!
  - Inversions: `_6`/`_56` (3rd in bass), `_46`/`_34` (5th in bass), `_2` (7th in bass), `-` (no chord).
- **Special marks (§3.4, §4.8, §8)**: `x&r"..."` uses chord-relative degrees and restarts its pattern on chord changes. Mark names are 1–4 letters, unique, **must NOT contain `A–G`**, and must not start/end with digits. Standalone `-` stops an active pattern or `@lN` copy.
- **Parallel harmony (§4.6–4.7)**: `@lN` copies 1-based line `N` and its aux rows (not lyrics). `@lN^±M` outputs a single parallel harmony voice where `|M|` must be `7n + {3, 4, 5, 6, 8}`. Inserting/deleting lines shifts all downstream `@lN` targets.
- **Lyrics (§5)**: Prefer `*l|"..."` (attaches to the numeric row above, crossing any intervening below-aux row) or `*l\""` (numeric row below), mapped sequentially syllable-to-note (`-` = sustain/melisma hold for one note slot; repeated `-` consumes one slot each). Bare `/*lyrics*/` / `/*lirics*/` rows are legacy-compatible, and `-` holds inside them do not leak as flats onto lower voices.

## 3. Musical Arranging Guidelines

- Preserve untouched melody pitches and sections unless explicitly asked to rewrite them.
- Avoid muddy narrow intervals (2nds/3rds) below `C3`; use clear root/inversion bass motion.
- Differentiate verse vs. chorus density and dynamics (`|s4`–`|s8`, `|si+`, `<   <`; group-footer dynamics are global, group-header dynamics target melody zone).
- Keep vocal parts within comfortable ranges (approx. `G3–E5` female, `C3–G4` male) with breathing rests (`0`) every 2–4 measures.
- Align Chinese/Cantonese lyrics cleanly (tone contour awareness, avoiding sustained melismas on checked syllables).

## 4. Verification Checklist

Before finishing any `.tymp` edit:
1. Run `tymp_validate` (MCP) or `tymp2musicXML --json-ast` (standalone, if available) and confirm **zero new syntax/alignment errors** in `diagnostics`.
2. Verify every modified row aligns cleanly on `||` and preserves exact measure column counts (`16 * beats / beatType`).
3. If any lines were added or removed, verify all `@lN` / `@lN^±M` line references below the edit still point to the intended 1-based line numbers.
4. Report changed line ranges, musical rationale, and validation diagnostics concisely.
