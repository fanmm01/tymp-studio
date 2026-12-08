import type { AstNote, AstResponse, AstVoice, MixerChannel } from '../api/types';

export type SynthBackend = 'webaudio' | 'loading-sf3' | 'spessasynth';

interface ScheduledNote {
  startSec: number;
  endSec: number;
  col: number;
  midi: number;
  vel: number;
  voiceIdx: number;
  program: number;
  isPerc: boolean;
}

interface TempoPoint {
  col: number;
  sec: number;
  bpm: number;
  accu: number;
}

interface ActiveVoiceNode {
  stop: (when?: number) => void;
}

function voiceColorChannel(voiceIdx: number, isPerc: boolean): number {
  if (isPerc) return 9; // GM MIDI drum channel (0-indexed 9 = ch 10)
  let ch = voiceIdx % 15;
  if (ch >= 9) ch += 1;
  return ch;
}

function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/** Builds a piecewise column -> seconds map respecting timeSegs & tempo directions. */
export function buildTimeline(ast: AstResponse): {
  points: TempoPoint[];
  colToSec: (col: number) => number;
  secToCol: (sec: number) => number;
  totalCols: number;
  totalSec: number;
} {
  const segs = [...(ast.timeSegs ?? [])].sort((a, b) => a.startCol - b.startCol);
  const dirs = [...(ast.directions ?? [])]
    .filter((d) => d.kind === 'tempo' && d.tempo > 0)
    .sort((a, b) => a.col - b.col);

  const defaultAccu = segs[0]?.accu > 0 ? segs[0].accu : 4;
  const defaultBpm = segs[0]?.tempo > 0 ? segs[0].tempo : 120;

  const changeMap = new Map<number, { bpm?: number; accu?: number }>();
  changeMap.set(0, { bpm: defaultBpm, accu: defaultAccu });
  for (const s of segs) {
    const cur = changeMap.get(s.startCol) ?? {};
    if (s.tempo > 0) cur.bpm = s.tempo;
    if (s.accu > 0) cur.accu = s.accu;
    changeMap.set(s.startCol, cur);
  }
  for (const d of dirs) {
    const cur = changeMap.get(d.col) ?? {};
    cur.bpm = d.tempo;
    changeMap.set(d.col, cur);
  }

  const cols = [...changeMap.keys()].sort((a, b) => a - b);
  const points: TempoPoint[] = [];
  let curSec = 0;
  let curBpm = defaultBpm;
  let curAccu = defaultAccu;
  let prevCol = 0;

  for (const c of cols) {
    if (c > prevCol) {
      const secPerCol = 60 / (curBpm * curAccu);
      curSec += (c - prevCol) * secPerCol;
    }
    const ch = changeMap.get(c)!;
    if (ch.bpm && ch.bpm > 0) curBpm = Math.max(20, Math.min(400, ch.bpm));
    if (ch.accu && ch.accu > 0) curAccu = ch.accu;
    points.push({ col: c, sec: curSec, bpm: curBpm, accu: curAccu });
    prevCol = c;
  }

  let maxCol = 0;
  for (const w of ast.works ?? []) {
    if (w.maxCol > maxCol) maxCol = w.maxCol;
  }
  for (const v of ast.voices ?? []) {
    for (const n of v.notes ?? []) {
      const endC = n.col + Math.max(1, n.dur / 15);
      if (endC > maxCol) maxCol = Math.ceil(endC);
    }
  }
  if (maxCol < 16) maxCol = 16;

  const colToSec = (col: number): number => {
    if (col <= 0) return 0;
    let pt = points[0];
    for (let i = 1; i < points.length; i++) {
      if (points[i].col <= col) pt = points[i];
      else break;
    }
    return pt.sec + (col - pt.col) * (60 / (pt.bpm * pt.accu));
  };

  const secToCol = (sec: number): number => {
    if (sec <= 0) return 0;
    let pt = points[0];
    for (let i = 1; i < points.length; i++) {
      if (points[i].sec <= sec) pt = points[i];
      else break;
    }
    return pt.col + (sec - pt.sec) * ((pt.bpm * pt.accu) / 60);
  };

  return {
    points,
    colToSec,
    secToCol,
    totalCols: maxCol,
    totalSec: colToSec(maxCol),
  };
}

function getDynamicVel(ast: AstResponse, voice: AstVoice, col: number): number {
  let lvl = 6; // mf default
  for (const d of ast.directions ?? []) {
    if (d.kind !== 'dynamic' || d.col > col) continue;
    if (d.scope === 0 || d.partRow === voice.line || d.partRow === voice.index) {
      if (d.level >= 1 && d.level <= 10) lvl = d.level;
    }
  }
  const base = Math.round(28 + (lvl / 10) * 86);
  return Math.max(20, Math.min(122, base));
}

function extractNotes(ast: AstResponse, colToSec: (col: number) => number): ScheduledNote[] {
  const out: ScheduledNote[] = [];
  const defaultAccu = ast.timeSegs?.[0]?.accu > 0 ? ast.timeSegs[0].accu : 4;

  for (const v of ast.voices ?? []) {
    const isPerc = v.kind === 1 || v.kind === 2 || v.unpitched > 0 || v.clef === 'percussion';
    const prog = Math.max(0, Math.min(127, (v.program > 0 ? v.program - 1 : 0)));
    const sorted = [...(v.notes ?? [])].sort((a, b) => a.col - b.col);

    // Track tie continuation starts so tied notes ring continuously
    const skipTieStop = new Set<AstNote>();
    const durBonus = new Map<AstNote, number>();

    for (let i = 0; i < sorted.length; i++) {
      const n = sorted[i];
      if (n.isRest || skipTieStop.has(n)) continue;
      if (n.tieStart) {
        let bonus = 0;
        let cur = n;
        for (let j = i + 1; j < sorted.length; j++) {
          const cand = sorted[j];
          if (cand.midi === cur.midi && cand.tieStop && !cand.isRest) {
            bonus += cand.dur;
            skipTieStop.add(cand);
            cur = cand;
            if (!cand.tieStart) break;
          } else if (cand.col > cur.col + 64) {
            break;
          }
        }
        if (bonus > 0) durBonus.set(n, bonus);
      }
    }

    for (const n of sorted) {
      if (n.isRest || skipTieStop.has(n)) continue;
      const midi = isPerc ? (n.midi >= 27 && n.midi <= 87 ? n.midi : 38) : n.midi;
      if (!isPerc && (midi < 12 || midi > 115)) continue;
      const totalTicks = Math.max(4, n.dur + (durBonus.get(n) ?? 0));
      const colsDur = (totalTicks / 60) * defaultAccu;
      const startSec = colToSec(n.col);
      const endSec = Math.max(startSec + 0.045, colToSec(n.col + colsDur));
      const vel = getDynamicVel(ast, v, n.col);
      out.push({
        startSec,
        endSec,
        col: n.col,
        midi,
        vel,
        voiceIdx: v.index,
        program: prog,
        isPerc,
      });
    }
  }
  out.sort((a, b) => a.startSec - b.startSec);
  return out;
}

class TympAudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private sfSynth: {
    noteOn: (ch: number, midi: number, vel: number) => void;
    noteOff: (ch: number, midi: number) => void;
    programChange: (ch: number, prog: number) => void;
    controllerChange: (ch: number, cc: number, val: number) => void;
    stopAll: (force?: boolean) => void;
  } | null = null;

  private backend: SynthBackend = 'webaudio';
  private sfProgress = 0;
  private sfError = '';
  private sfLoadingPromise: Promise<void> | null = null;
  private statusListeners = new Set<() => void>();

  // Playback transport state
  private playing = false;
  private rafId: number | null = null;
  private schedTimer: number | null = null;
  private notes: ScheduledNote[] = [];
  private nextIdx = 0;
  private scoreStartSec = 0;
  private ctxStartTime = 0;
  private tempoScale = 1.0;
  private loopEnabled = false;
  private loopStartCol = 0;
  private loopEndCol = 32;
  private metronome = false;
  private lastMetroBeat = -1;
  private timeline: ReturnType<typeof buildTimeline> | null = null;
  private activeAst: AstResponse | null = null;
  private mixer: Record<string, MixerChannel> = {};
  private onTickCb: ((col: number, sec: number, playing: boolean) => void) | null = null;
  private activeWebNodes = new Set<ActiveVoiceNode>();
  private pendingOffTimers: number[] = [];
  private noiseBuf: AudioBuffer | null = null;
  private lastProgramByCh = new Map<number, number>();

  public getStatus(): { backend: SynthBackend; progress: number; error: string } {
    return { backend: this.backend, progress: this.sfProgress, error: this.sfError };
  }

  public onStatus(cb: () => void): () => void {
    this.statusListeners.add(cb);
    return () => this.statusListeners.delete(cb);
  }

  private emitStatus() {
    this.statusListeners.forEach((cb) => cb());
  }

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    if (!this.ctx) {
      const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AC) return null;
      this.ctx = new AC({ latencyHint: 'interactive' });
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = 0.72;
      const comp = this.ctx.createDynamicsCompressor();
      comp.threshold.value = -10;
      comp.ratio.value = 4;
      this.masterGain.connect(comp);
      comp.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  /** Lazily fetches MS Basic.sf3 (cached via CacheStorage) and initializes spessasynth_lib v4 WorkletSynthesizer. */
  public async loadSoundFont(url = '/api/v1/audio/soundfont'): Promise<void> {
    if (this.sfSynth) return;
    if (this.sfLoadingPromise) return this.sfLoadingPromise;
    this.sfLoadingPromise = this._doLoadSoundFont(url).finally(() => {
      this.sfLoadingPromise = null;
    });
    return this.sfLoadingPromise;
  }

  private async _doLoadSoundFont(url: string): Promise<void> {
    const ctx = this.ensureContext();
    if (!ctx || !ctx.audioWorklet) {
      this.sfError = '浏览器不支持 AudioWorklet，已使用内置合成器';
      this.emitStatus();
      return;
    }
    this.backend = 'loading-sf3';
    this.sfProgress = 5;
    this.sfError = '';
    this.emitStatus();

    try {
      let buf: ArrayBuffer | null = null;
      const cacheName = 'tymp-studio-sf-v1';
      if ('caches' in window) {
        try {
          const cache = await caches.open(cacheName);
          const cached = await cache.match(url);
          if (cached && cached.ok) {
            this.sfProgress = 65;
            this.emitStatus();
            buf = await cached.arrayBuffer();
          }
        } catch {
          // CacheStorage unavailable (e.g. opaque desktop webview origin)
        }
      }

      if (!buf) {
        const res = await fetch(url, { credentials: 'include' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const total = parseInt(res.headers.get('content-length') || '0', 10);
        if (res.body && total > 0) {
          const reader = res.body.getReader();
          const chunks: Uint8Array[] = [];
          let received = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              chunks.push(value);
              received += value.byteLength;
              this.sfProgress = Math.min(82, Math.round((received / total) * 80));
              this.emitStatus();
            }
          }
          const merged = new Uint8Array(received);
          let off = 0;
          for (const c of chunks) {
            merged.set(c, off);
            off += c.byteLength;
          }
          buf = merged.buffer;
          if ('caches' in window) {
            try {
              const cache = await caches.open(cacheName);
              await cache.put(url, new Response(merged, { headers: { 'Content-Type': 'application/octet-stream' } }));
            } catch { /* ignore */ }
          }
        } else {
          buf = await res.arrayBuffer();
        }
      }

      this.sfProgress = 88;
      this.emitStatus();
      await ctx.audioWorklet.addModule('/spessasynth_processor.min.js');
      const mod = await import('spessasynth_lib');
      const synth = new mod.WorkletSynthesizer(ctx);
      synth.connect(this.masterGain ?? ctx.destination);
      await synth.isReady;
      await synth.soundBankManager.addSoundBank(buf, 'ms-basic');
      this.sfSynth = synth as unknown as TympAudioEngine['sfSynth'];
      this.backend = 'spessasynth';
      this.sfProgress = 100;
      this.emitStatus();
    } catch (e) {
      this.backend = 'webaudio';
      this.sfProgress = 0;
      this.sfError = e instanceof Error ? e.message : String(e);
      this.emitStatus();
    }
  }

  public setMixer(mixer: Record<string, MixerChannel>) {
    this.mixer = mixer;
  }

  public setOptions(opts: {
    tempoScale?: number;
    loopEnabled?: boolean;
    loopRange?: [number, number];
    metronome?: boolean;
  }) {
    if (opts.tempoScale !== undefined && opts.tempoScale !== this.tempoScale) {
      if (this.playing && this.ctx) {
        const curScoreSec = this.getCurrentScoreSec();
        this.scoreStartSec = curScoreSec;
        this.ctxStartTime = this.ctx.currentTime;
      }
      this.tempoScale = Math.max(0.4, Math.min(2.0, opts.tempoScale));
    }
    if (opts.loopEnabled !== undefined) this.loopEnabled = opts.loopEnabled;
    if (opts.loopRange) {
      this.loopStartCol = Math.min(opts.loopRange[0], opts.loopRange[1]);
      this.loopEndCol = Math.max(opts.loopRange[0] + 4, opts.loopRange[1]);
    }
    if (opts.metronome !== undefined) this.metronome = opts.metronome;
  }

  private getVoiceMix(voiceIdx: number): { gain: number; pan: number; audible: boolean } {
    const entries = Object.values(this.mixer);
    const anySolo = entries.some((c) => c.solo);
    const ch = this.mixer[String(voiceIdx)];
    if (!ch) {
      return { gain: anySolo ? 0 : 0.85, pan: 0, audible: !anySolo };
    }
    const audible = anySolo ? ch.solo && !ch.mute : !ch.mute;
    return { gain: audible ? ch.volume : 0, pan: ch.pan, audible };
  }

  /** Instant single-note audition (used for typing, AUX-INS octave shifts, click feedback). */
  public auditionNote(midi: number, program = 0, durationSec = 0.34, vel = 86, isPerc = false) {
    const ctx = this.ensureContext();
    if (!ctx) return;
    if (this.sfSynth) {
      const ch = isPerc ? 9 : 14;
      if (!isPerc && this.lastProgramByCh.get(ch) !== program) {
        this.sfSynth.programChange(ch, program);
        this.lastProgramByCh.set(ch, program);
      }
      this.sfSynth.controllerChange(ch, 7, 108);
      this.sfSynth.noteOn(ch, midi, vel);
      const t = window.setTimeout(() => {
        try { this.sfSynth?.noteOff(ch, midi); } catch { /* ignore */ }
      }, Math.round(durationSec * 1000));
      this.pendingOffTimers.push(t);
      return;
    }
    this.triggerWebNote(ctx, ctx.currentTime, durationSec, midi, vel / 127, program, 0, isPerc);
  }

  /** Instant chord audition (used in autocomplete Alt+P & chord browser). */
  public auditionChord(midis: number[], program = 0) {
    midis.forEach((m, i) => {
      window.setTimeout(() => this.auditionNote(m, program, 0.72, 74), i * 18);
    });
  }

  private triggerClick(accent: boolean, when: number) {
    const ctx = this.ctx;
    if (!ctx || !this.masterGain) return;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(accent ? 1320 : 880, when);
    g.gain.setValueAtTime(accent ? 0.22 : 0.12, when);
    g.gain.exponentialRampToValueAtTime(0.0008, when + 0.045);
    osc.connect(g);
    g.connect(this.masterGain);
    osc.start(when);
    osc.stop(when + 0.05);
  }

  private getNoiseBuffer(ctx: AudioContext): AudioBuffer {
    if (this.noiseBuf) return this.noiseBuf;
    const len = Math.floor(ctx.sampleRate * 0.25);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    this.noiseBuf = buf;
    return buf;
  }

  private triggerWebNote(
    ctx: AudioContext,
    startAt: number,
    durSec: number,
    midi: number,
    amp: number,
    program: number,
    pan: number,
    isPerc: boolean
  ) {
    if (!this.masterGain || amp <= 0.002) return;
    const safeStart = Math.max(ctx.currentTime, startAt);
    const panner = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
    if (panner) {
      panner.pan.setValueAtTime(Math.max(-1, Math.min(1, pan)), safeStart);
      panner.connect(this.masterGain);
    }
    const dest = panner ?? this.masterGain;

    if (isPerc) {
      if (midi === 35 || midi === 36) {
        // Kick drum
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(140, safeStart);
        osc.frequency.exponentialRampToValueAtTime(42, safeStart + 0.14);
        g.gain.setValueAtTime(amp * 0.65, safeStart);
        g.gain.exponentialRampToValueAtTime(0.001, safeStart + 0.22);
        osc.connect(g); g.connect(dest);
        osc.start(safeStart); osc.stop(safeStart + 0.23);
        return;
      }
      // Snare / Hi-hat noise burst
      const src = ctx.createBufferSource();
      src.buffer = this.getNoiseBuffer(ctx);
      const flt = ctx.createBiquadFilter();
      flt.type = midi >= 42 && midi <= 46 ? 'highpass' : 'bandpass';
      flt.frequency.setValueAtTime(midi >= 42 && midi <= 46 ? 6200 : 1800, safeStart);
      const g = ctx.createGain();
      const d = midi === 46 || midi === 49 ? 0.24 : 0.09;
      g.gain.setValueAtTime(amp * 0.34, safeStart);
      g.gain.exponentialRampToValueAtTime(0.001, safeStart + d);
      src.connect(flt); flt.connect(g); g.connect(dest);
      src.start(safeStart); src.stop(safeStart + d + 0.01);
      return;
    }

    // GM-aware lightweight timbre approximation
    const freq = midiToFreq(midi);
    const isStrings = program >= 40 && program <= 55;
    const isBrass = program >= 56 && program <= 63;
    const isWind = program >= 64 && program <= 79;
    const isGuitar = program >= 24 && program <= 39;
    const isOrgan = program >= 16 && program <= 23;

    const osc = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    const flt = ctx.createBiquadFilter();
    const env = ctx.createGain();

    osc.frequency.setValueAtTime(freq, safeStart);
    osc2.frequency.setValueAtTime(freq * (isStrings || isBrass ? 1.003 : 2), safeStart);

    if (isStrings) {
      osc.type = 'sawtooth'; osc2.type = 'triangle';
      flt.frequency.setValueAtTime(Math.min(4200, freq * 4.5), safeStart);
    } else if (isBrass) {
      osc.type = 'sawtooth'; osc2.type = 'sawtooth';
      flt.frequency.setValueAtTime(Math.min(3600, freq * 5), safeStart);
    } else if (isWind) {
      osc.type = 'triangle'; osc2.type = 'sine';
      flt.frequency.setValueAtTime(Math.min(3800, freq * 3.5), safeStart);
    } else if (isGuitar) {
      osc.type = 'triangle'; osc2.type = 'sawtooth';
      flt.frequency.setValueAtTime(Math.min(5000, freq * 6), safeStart);
      flt.frequency.exponentialRampToValueAtTime(Math.max(400, freq * 1.6), safeStart + Math.min(durSec, 0.5));
    } else if (isOrgan) {
      osc.type = 'sine'; osc2.type = 'triangle';
      flt.frequency.setValueAtTime(4800, safeStart);
    } else {
      // Piano / vocal lead: warm bright pluck-sustain
      osc.type = 'triangle'; osc2.type = 'sine';
      flt.frequency.setValueAtTime(Math.min(6200, freq * 7), safeStart);
      flt.frequency.exponentialRampToValueAtTime(Math.max(520, freq * 2.2), safeStart + Math.min(durSec, 0.7));
    }
    flt.type = 'lowpass';

    const g2 = ctx.createGain();
    g2.gain.value = isStrings || isBrass ? 0.45 : isGuitar ? 0.22 : 0.18;

    const peak = amp * 0.28;
    const attack = isStrings ? 0.055 : isWind ? 0.032 : isBrass ? 0.025 : 0.008;
    const release = isStrings ? 0.16 : isGuitar ? 0.12 : 0.09;
    const endAt = safeStart + Math.max(0.05, durSec);

    env.gain.setValueAtTime(0.0001, safeStart);
    env.gain.linearRampToValueAtTime(peak, safeStart + attack);
    if (isGuitar || (!isStrings && !isWind && !isOrgan && !isBrass)) {
      env.gain.exponentialRampToValueAtTime(Math.max(0.0008, peak * 0.42), Math.min(endAt, safeStart + 0.35));
    } else {
      env.gain.setValueAtTime(peak * 0.85, Math.max(safeStart + attack, endAt - 0.02));
    }
    env.gain.setValueAtTime(Math.max(0.0008, peak * 0.38), endAt);
    env.gain.exponentialRampToValueAtTime(0.0001, endAt + release);

    osc.connect(flt);
    osc2.connect(g2); g2.connect(flt);
    flt.connect(env);
    env.connect(dest);

    osc.start(safeStart);
    osc2.start(safeStart);
    osc.stop(endAt + release + 0.02);
    osc2.stop(endAt + release + 0.02);

    const handle: ActiveVoiceNode = {
      stop: () => {
        try {
          const now = ctx.currentTime;
          env.gain.cancelScheduledValues(now);
          env.gain.setTargetAtTime(0.0001, now, 0.015);
          osc.stop(now + 0.06);
          osc2.stop(now + 0.06);
        } catch { /* ignore */ }
      },
    };
    this.activeWebNodes.add(handle);
    osc.onended = () => {
      this.activeWebNodes.delete(handle);
    };
  }

  public getCurrentScoreSec(): number {
    if (!this.playing || !this.ctx) return this.scoreStartSec;
    return this.scoreStartSec + (this.ctx.currentTime - this.ctxStartTime) * this.tempoScale;
  }

  public play(
    ast: AstResponse,
    startCol: number,
    onTick: (col: number, sec: number, playing: boolean) => void
  ) {
    this.stop(false);
    const ctx = this.ensureContext();
    if (!ctx) return;

    this.activeAst = ast;
    this.timeline = buildTimeline(ast);
    this.notes = extractNotes(ast, this.timeline.colToSec);
    this.onTickCb = onTick;

    const clampedCol = Math.max(0, Math.min(startCol, this.timeline.totalCols));
    this.scoreStartSec = this.timeline.colToSec(clampedCol);
    this.ctxStartTime = ctx.currentTime + 0.025;
    this.lastMetroBeat = -1;

    // Binary search first note >= scoreStartSec
    let lo = 0;
    let hi = this.notes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.notes[mid].startSec < this.scoreStartSec - 0.005) lo = mid + 1;
      else hi = mid;
    }
    this.nextIdx = lo;
    this.playing = true;

    this.schedTimer = window.setInterval(() => this.scheduleAhead(), 25);
    this.scheduleAhead();

    const loopRaf = () => {
      if (!this.playing || !this.timeline) return;
      const s = this.getCurrentScoreSec();
      const c = this.timeline.secToCol(s);
      if (this.loopEnabled && this.loopEndCol > this.loopStartCol && c >= this.loopEndCol) {
        this.seekToCol(this.loopStartCol);
      } else if (s > this.timeline.totalSec + 0.45) {
        this.stop(true);
        return;
      } else {
        this.onTickCb?.(c, s, true);
      }
      this.rafId = requestAnimationFrame(loopRaf);
    };
    this.rafId = requestAnimationFrame(loopRaf);
  }

  public seekToCol(col: number) {
    if (!this.timeline || !this.ctx) return;
    this.silenceAllVoices();
    this.scoreStartSec = this.timeline.colToSec(Math.max(0, col));
    this.ctxStartTime = this.ctx.currentTime + 0.015;
    this.lastMetroBeat = -1;
    let lo = 0;
    let hi = this.notes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.notes[mid].startSec < this.scoreStartSec - 0.005) lo = mid + 1;
      else hi = mid;
    }
    this.nextIdx = lo;
    this.onTickCb?.(col, this.scoreStartSec, this.playing);
  }

  private scheduleAhead() {
    if (!this.playing || !this.ctx || !this.timeline) return;
    const lookAheadReal = 0.14;
    const nowCtx = this.ctx.currentTime;
    const curScoreSec = this.getCurrentScoreSec();
    const horizonScoreSec = curScoreSec + lookAheadReal * this.tempoScale;
    const loopEndSec =
      this.loopEnabled && this.loopEndCol > this.loopStartCol
        ? this.timeline.colToSec(this.loopEndCol)
        : Infinity;

    while (this.nextIdx < this.notes.length) {
      const n = this.notes[this.nextIdx];
      if (n.startSec > horizonScoreSec || n.startSec >= loopEndSec) break;
      this.nextIdx++;

      const mix = this.getVoiceMix(n.voiceIdx);
      if (!mix.audible) continue;

      const deltaReal = (n.startSec - curScoreSec) / this.tempoScale;
      const when = Math.max(nowCtx, nowCtx + deltaReal);
      const durReal = Math.max(0.04, (n.endSec - n.startSec) / this.tempoScale);

      if (this.sfSynth) {
        const ch = voiceColorChannel(n.voiceIdx, n.isPerc);
        const delayMs = Math.max(0, Math.round((when - nowCtx) * 1000));
        const offMs = delayMs + Math.round(durReal * 1000);
        const volCC = Math.max(0, Math.min(127, Math.round(mix.gain * 127)));
        const panCC = Math.max(0, Math.min(127, Math.round((mix.pan + 1) * 63.5)));

        const onT = window.setTimeout(() => {
          if (!this.playing || !this.sfSynth) return;
          if (!n.isPerc && this.lastProgramByCh.get(ch) !== n.program) {
            this.sfSynth.programChange(ch, n.program);
            this.lastProgramByCh.set(ch, n.program);
          }
          this.sfSynth.controllerChange(ch, 7, volCC);
          this.sfSynth.controllerChange(ch, 10, panCC);
          this.sfSynth.noteOn(ch, n.midi, n.vel);
        }, delayMs);
        const offT = window.setTimeout(() => {
          try { this.sfSynth?.noteOff(ch, n.midi); } catch { /* ignore */ }
        }, offMs);
        this.pendingOffTimers.push(onT, offT);
      } else {
        this.triggerWebNote(
          this.ctx,
          when,
          durReal,
          n.midi,
          (n.vel / 127) * mix.gain,
          n.program,
          mix.pan,
          n.isPerc
        );
      }
    }

    // Metronome scheduling
    if (this.metronome && this.activeAst) {
      const seg = this.activeAst.timeSegs?.[0];
      const beats = seg && seg.beats > 0 ? seg.beats : 4;
      const beatType = seg && seg.beatType > 0 ? seg.beatType : 4;
      const accu = seg && seg.accu > 0 ? seg.accu : 4;
      const beatCols = Math.max(1, Math.floor((accu * 4) / beatType));
      const curCol = this.timeline.secToCol(curScoreSec);
      const nextBeat = Math.floor(curCol / beatCols) + (curCol % beatCols === 0 ? 0 : 1);
      if (nextBeat !== this.lastMetroBeat) {
        const bSec = this.timeline.colToSec(nextBeat * beatCols);
        if (bSec <= horizonScoreSec && bSec < loopEndSec) {
          this.lastMetroBeat = nextBeat;
          const when = nowCtx + Math.max(0, (bSec - curScoreSec) / this.tempoScale);
          this.triggerClick(nextBeat % beats === 0, when);
        }
      }
    }
  }

  private silenceAllVoices() {
    for (const id of this.pendingOffTimers) clearTimeout(id);
    this.pendingOffTimers = [];
    this.activeWebNodes.forEach((n) => n.stop());
    this.activeWebNodes.clear();
    try { this.sfSynth?.stopAll(true); } catch { /* ignore */ }
  }

  public stop(notify = true) {
    this.playing = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.schedTimer !== null) {
      clearInterval(this.schedTimer);
      this.schedTimer = null;
    }
    this.silenceAllVoices();
    if (notify && this.onTickCb && this.timeline) {
      const col = this.timeline.secToCol(this.scoreStartSec);
      this.onTickCb(col, this.scoreStartSec, false);
    }
  }

  public isPlaying(): boolean {
    return this.playing;
  }
}

export const audioEngine = new TympAudioEngine();
