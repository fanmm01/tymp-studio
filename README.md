# Tymp Studio

> **Modern Cross-Platform IDE & Self-Hosted Web Workstation for `.tymp` Text Music Notation**

Tymp Studio brings a modern DAW / IDE authoring experience to the `.tymp` text notation specification (`docs_rule.md`), while preserving a **100% lossless text-first invariant** (every saved file remains pure standard `.tymp` compatible with `tymp2musicxml.exe`).

## Key Capabilities

- **Absolute-Octave Vertical Grid (Canvas 2D)** — One-click toggle (`Ctrl+Shift+O`) between:
  - **Octave-Band Ladder** (default): every note in octave `O` (e.g. `O5 c²` or `O8 c⁵`) renders strictly one horizontal band above `O-1`, with `120 ms` spring vertical animation (0% idle CPU) and optional global octave lock.
  - **Diatonic Pitch-Contour Roll** & **Chromatic Pitch-Contour Roll** (with mini piano-key strip).
- **Click-Anywhere Virtual Whitespace & Smart Beat Navigation**:
  - Click any empty column (including past EOL) without dirtying the file; spaces are padded only on typing.
  - `Tab` jumps to next whole beat; `Shift+Tab` jumps to next half-beat (switchable to `Back-Tab` preset); `Alt+←/→` by beat; `Ctrl+←/→` by measure; smart `Backspace` un-indents blank beat gaps.
- **`Insert` (`AUX-INS`) Aux-Row & Single-Note Lyric Mode (Phase A Zero-Core-Change)**:
  - Press `Insert` to enter `AUX-INS`. Typing `. ' * + - ~` writes directly into the nearest empty above-aux row (avoiding `|...|` pipe spans), auto-inserting a new `||`-aligned blank row and atomically renumbering all `@lN` / `@lN^±M` references when full.
  - `Backspace`/`Delete` pops the topmost aux mark (LIFO) with optional auto-collapse.
  - Press `"` / `L` / start Chinese IME (or `Ctrl+L` in `EDIT` mode) to open the inline `LyricPill` right beneath any attachable note, preserving `*l|"..."` external `|mf` directives byte-for-byte. Leading sparse gap lyrics are stored in `.tympproj.json` `lyricDrafts` and auto-flushed once preceding slots are filled.
- **Smart Multi-Aux Display (`Alt+A`)**: `auto` (collapse all-empty rows), `expanded` (all physical rows), `compact` (inline corner badges).
- **Modern IDE Autocomplete (`Ctrl+Space`)**:
  - Diatonic-ranked chords with `Alt+P` instant audition & inversions (`_6`, `_46`, `_56`, `_34`, `_2`).
  - Mark definition snippet templates (`&r"..."`, `P(V)&r"..."`, `x~{...}`, `&g"..."`).
  - Inline **SVG 6-string guitar fretboard diagrams** for `{D/xx0232}` voicings.
  - Instrument-scoped mark shadowing, `|` directives, `instruments.h` fuzzy prototypes, and `@lN^±M` parallel harmony.
- **11-Format Conversion Pipeline + Pure ISO C99 SV2 `.svp` Core (Decision D5)**:
  - `core/tymp2svp.c` (`core/tymp2svp.exe`): **zero-dependency pure ISO C99** generator producing Synthesizer V Studio 2 Pro `version: 196` `.svp` JSON (exact integer blicks `11,760,000 × tick60` for 3/5/6/7-tuplets, cross-measure `<Tie>` merge, punctuation stripping, orphan `-` → `啊`, `rit./rall./accel.` + `--ref-mid` SMF tempo sync, optional `--auto-expr` 9-lane cubic automation with `breathiness ≥ 0`).
  - Live `sv2-realtime-bridge` v2.0 push with **mandatory pre-write confirmation token**, Lua filename guard (`WRONG_SV2_INSTANCE`), voicebank preservation, and Chinese polyphone hints.
  - MusicXML 4.0, MIDI (MuseScore 4 + built-in pure-Go SMF Type 1 fallback), `.mscz` (with per-staff `<Dynamic>` mirroring), five-line staff PDF, built-in **A4 vector SVG/PDF Jianpu engraver**, WAV, MP3, `.tymp`, `.expanded.tymp`.
- **Dual-Engine Real-Time Audio Playback & Mixer**:
  - Streams and caches `MS Basic.sf3` into `spessasynth_lib` v4 `WorkletSynthesizer`, with an instant low-latency polyphonic WebAudio GM-timbre fallback synth, per-voice Volume/Pan/Mute/Solo, Loop, `0.5×–1.5×` speed, metronome, and **A/B diff audition**.
- **Antigravity AI Arranger — 4-Tier Permission System**:
  1. `plan` (`READ-ONLY`): `--mode plan --sandbox`
  2. `patch-review` (`REVIEW`, default): `--mode accept-edits --sandbox` (staging buffer + Canvas Music Diff + A/B audition + Accept/Reject)
  3. `workspace-auto` (`AUTO-WS`): `--mode auto --sandbox` (Pre-Turn snapshot + direct write + Undo hot-reload)
  4. `host-unrestricted` (`FULL-ACCESS`): `--mode auto --dangerously-skip-permissions` (requires `--allow-ai-full-access` server flag + secondary password elevation with TTL; forbidden with `--unsafe-no-auth` on non-loopback). Includes Pre-Turn snapshot & one-click rollback, `.tymp-audit.jsonl` audit log, process-tree Kill Switch, and independent `sv2AutoPush` toggle.

## Quick Start

### 1. Build C Core Binaries
```powershell
.\scripts\build_core.ps1
```
Produces 5 zero-warning C99 binaries in `core/`: `tymp2musicxml.exe`, `tymp2svp.exe`, `musicxml2tymp.exe`, `newfileMaker_full0_1.exe`, `tympTools.exe`.

### 2. Build Frontend
```powershell
cd frontend
npm install
npx vitest run
npm run build
```

### 3. Run Self-Hosted Web Workstation (`--serve`)
```powershell
go build -tags server -o dist\tymp-studio-server.exe .
.\dist\tymp-studio-server.exe --serve 127.0.0.1:8080 --workspace .\sample_workspace --password your-secret
```
To allow Tier-4 Full-Access AI (`host-unrestricted`, still requires in-app password elevation):
```powershell
.\dist\tymp-studio-server.exe --serve 0.0.0.0:8080 --workspace D:\Scores --password your-secret --allow-ai-full-access
```
(Place behind Caddy/Nginx for HTTPS — see [Caddyfile.example](file:///d:/Datastruct/tymp-studio/Caddyfile.example).)

### 4. Build Native Cross-Platform Desktop App (Wails v2)
```powershell
wails build -clean -o tymp-studio.exe
```
Outputs `build\bin\tymp-studio.exe` (keep `core\` beside the executable or pass `--core-dir`).

### 5. Standalone Pure C99 `.svp` CLI Usage
```powershell
.\core\tymp2svp.exe score.tymp vocal.svp --vocals-only --auto-expr --lang mandarin --orphan-lyric 啊
```

### 6. Built-in MCP Server (invoked automatically by Antigravity AI turns)
```powershell
.\dist\tymp-studio-server.exe --mcp --workspace .\sample_workspace --permission patch-review
```

## Syncing Upstream Core
```powershell
.\scripts\sync_core.ps1
```
Copies updated parser sources from `d:\Datastruct\luoguc` into `core/` without touching the upstream repository.
