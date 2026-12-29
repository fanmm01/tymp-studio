import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Clock,
  Copy,
  Mic,
  MicOff,
  Music2,
  Play,
  PlusCircle,
  Radio,
  Square,
  Volume2,
} from 'lucide-react';
import { buildInsertChordProgressionTransaction } from '../../../audio/notesToTymp';
import { detectPitchYin, midiToNoteLabel } from '../../../audio/pitchTranscription';
import { computeDelayTable } from '../../../audio/tempoMeterDetect';
import { parseChordToMidi, SEMI_FLAT, SEMI_SHARP } from '../../../editor/chordCatalog';
import { midiToTympPitchInKey } from '../../../editor/transposeTransaction';
import { useStudioStore } from '../../../store/studioStore';

const REF_TONES: ReadonlyArray<{ label: string; midi: number; desc: string }> = [
  { label: 'A4 (440)', midi: 69, desc: '国际标准音' },
  { label: 'C4 (中音Do)', midi: 60, desc: '中央 C' },
  { label: 'E2 (6弦)', midi: 40, desc: '吉他 6 弦' },
  { label: 'A2 (5弦)', midi: 45, desc: '吉他 5 弦' },
  { label: 'D3 (4弦)', midi: 50, desc: '吉他 4 弦' },
  { label: 'G3 (3弦)', midi: 55, desc: '吉他 3 弦' },
  { label: 'B3 (2弦)', midi: 59, desc: '吉他 2 弦' },
  { label: 'E4 (1弦)', midi: 64, desc: '吉他 1 弦' },
];

interface ProgressionPreset {
  id: string;
  name: string;
  style: string;
  degrees: Array<{ deg: number; quality: 'maj' | 'm' | 'dim' | '7' | 'maj7' | 'm7'; flatRoot?: boolean }>;
}

const PROGRESSION_PRESETS: ProgressionPreset[] = [
  {
    id: '4536251',
    name: '4536251 经典华语抒情',
    style: '流行/抒情',
    degrees: [
      { deg: 4, quality: 'maj7' },
      { deg: 5, quality: 'maj' },
      { deg: 3, quality: 'm7' },
      { deg: 6, quality: 'm7' },
      { deg: 2, quality: 'm7' },
      { deg: 5, quality: '7' },
      { deg: 1, quality: 'maj' },
    ],
  },
  {
    id: 'canon',
    name: '卡农进行 (1-5-6-3-4-1-4-5)',
    style: '万能抒情',
    degrees: [
      { deg: 1, quality: 'maj' },
      { deg: 5, quality: 'maj' },
      { deg: 6, quality: 'm' },
      { deg: 3, quality: 'm' },
      { deg: 4, quality: 'maj' },
      { deg: 1, quality: 'maj' },
      { deg: 4, quality: 'maj' },
      { deg: 5, quality: 'maj' },
    ],
  },
  {
    id: 'oudou',
    name: '日系王道进行 (IV-V-iii-vi)',
    style: 'J-Pop/动漫',
    degrees: [
      { deg: 4, quality: 'maj7' },
      { deg: 5, quality: '7' },
      { deg: 3, quality: 'm7' },
      { deg: 6, quality: 'm7' },
    ],
  },
  {
    id: 'komuro',
    name: '小室进行 (vi-IV-V-I)',
    style: '燃系/摇滚',
    degrees: [
      { deg: 6, quality: 'm' },
      { deg: 4, quality: 'maj' },
      { deg: 5, quality: 'maj' },
      { deg: 1, quality: 'maj' },
    ],
  },
  {
    id: 'pop1645',
    name: '抒情四和弦 (I-vi-IV-V)',
    style: '民谣/流行',
    degrees: [
      { deg: 1, quality: 'maj' },
      { deg: 6, quality: 'm' },
      { deg: 4, quality: 'maj' },
      { deg: 5, quality: 'maj' },
    ],
  },
  {
    id: 'gufeng',
    name: '国风五声进行 (vi-IV-V-iii-vi)',
    style: '国风/古风',
    degrees: [
      { deg: 6, quality: 'm7' },
      { deg: 4, quality: 'maj7' },
      { deg: 5, quality: 'maj' },
      { deg: 3, quality: 'm7' },
      { deg: 6, quality: 'm' },
    ],
  },
  {
    id: 'jazz251',
    name: '爵士标准 (ii7-V7-Imaj7-vi7)',
    style: 'Jazz/CityPop',
    degrees: [
      { deg: 2, quality: 'm7' },
      { deg: 5, quality: '7' },
      { deg: 1, quality: 'maj7' },
      { deg: 6, quality: 'm7' },
    ],
  },
  {
    id: 'epic-minor',
    name: '史诗小调循环 (vi-IV-V-vi)',
    style: '戏剧/燃曲',
    degrees: [
      { deg: 6, quality: 'm' },
      { deg: 4, quality: 'maj' },
      { deg: 5, quality: 'maj' },
      { deg: 6, quality: 'm' },
    ],
  },
];

const MAJOR_SCALE_OFFSETS = [0, 2, 4, 5, 7, 9, 11] as const;

function buildChordSymbol(
  tonicPc: number,
  deg: number,
  quality: 'maj' | 'm' | 'dim' | '7' | 'maj7' | 'm7',
  preferFlat: boolean,
  flatRoot = false
): string {
  const semi = MAJOR_SCALE_OFFSETS[(deg - 1 + 7) % 7] - (flatRoot ? 1 : 0);
  const pc = ((tonicPc + semi) % 12 + 12) % 12;
  const root = (preferFlat ? SEMI_FLAT : SEMI_SHARP)[pc];
  const suf = quality === 'maj' ? '' : quality;
  return `${root}${suf}`;
}

export const UtilitiesTab: React.FC = () => {
  const ast = useStudioStore((s) => s.ast);
  const content = useStudioStore((s) => s.content);
  const caret = useStudioStore((s) => s.caret);
  const commitTransaction = useStudioStore((s) => s.commitTransaction);
  const showToast = useStudioStore((s) => s.showToast);

  // Determine current score's active key, chordFollow mode (~ disables movable-do chord shift), and BPM
  const scoreContext = useMemo(() => {
    const seg = ast?.timeSegs?.[0];
    const fifths = seg?.fifths ?? 0;
    const tempo = seg?.tempo && seg.tempo > 0 ? seg.tempo : 120;
    const mcols = seg?.mcols && seg.mcols > 0 ? seg.mcols : 16;
    const tonicPc = ((fifths * 7) % 12 + 12) % 12;
    const preferFlat = fifths < 0;
    const keyRoot = (preferFlat ? SEMI_FLAT : SEMI_SHARP)[tonicPc];
    // Per C99 `core/tymp2musicXML.c`, `|=Key~` disables chord_follow (concert pitch); without `~`, chords transpose from C!
    const hasTildeKey = /\|(?:1)?=(?:[#b+-]|♯|♭)?[A-Ga-g](?:[#b+-]|♯|♭)?[mM]?~/.test(content);
    const chordFollow = fifths !== 0 && !hasTildeKey;
    return { fifths, tempo, mcols, tonicPc, preferFlat, keyRoot, chordFollow };
  }, [ast, content]);

  /* ── 1. Live Microphone Chromatic Tuner & Movable-Do Hum Monitor ────────── */
  const [tunerOn, setTunerOn] = useState(false);
  const [tunerStarting, setTunerStarting] = useState(false);
  const [tunerErr, setTunerErr] = useState('');
  const [a4Hz, setA4Hz] = useState(440);
  const [tunerReading, setTunerReading] = useState<{
    freqHz: number;
    noteLabel: string;
    midi: number;
    cents: number;
    clarity: number;
    jianpu: string;
  } | null>(null);
  const [humDraft, setHumDraft] = useState<string[]>([]);
  const [activeRefMidi, setActiveRefMidi] = useState<number | null>(null);

  const micStreamRef = useRef<MediaStream | null>(null);
  const micCtxRef = useRef<AudioContext | null>(null);
  const micRafRef = useRef<number | null>(null);
  const tunerSessionRef = useRef(0);
  const refCtxRef = useRef<AudioContext | null>(null);
  const a4Ref = useRef(a4Hz);
  a4Ref.current = a4Hz;
  const fifthsRef = useRef(scoreContext.fifths);
  fifthsRef.current = scoreContext.fifths;
  const preferFlatRef = useRef(scoreContext.preferFlat);
  preferFlatRef.current = scoreContext.preferFlat;

  const stopRefTone = () => {
    if (refCtxRef.current) {
      try {
        void refCtxRef.current.close();
      } catch {
        /* ignore */
      }
      refCtxRef.current = null;
    }
    setActiveRefMidi(null);
  };

  const toggleRefTone = (midi: number) => {
    if (activeRefMidi === midi) {
      stopRefTone();
      return;
    }
    stopRefTone();
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    refCtxRef.current = ctx;
    const freq = a4Hz * Math.pow(2, (midi - 69) / 12);
    const osc = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    osc2.type = 'triangle';
    osc2.frequency.value = freq;
    const g2 = ctx.createGain();
    g2.gain.value = 0.2;
    g.gain.setValueAtTime(0.001, ctx.currentTime);
    g.gain.linearRampToValueAtTime(0.24, ctx.currentTime + 0.04);
    osc.connect(g);
    osc2.connect(g2);
    g2.connect(g);
    g.connect(ctx.destination);
    osc.start();
    osc2.start();
    setActiveRefMidi(midi);
  };

  const stopTuner = () => {
    tunerSessionRef.current += 1;
    if (micRafRef.current !== null) {
      cancelAnimationFrame(micRafRef.current);
      micRafRef.current = null;
    }
    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((t) => t.stop());
      micStreamRef.current = null;
    }
    if (micCtxRef.current) {
      try {
        void micCtxRef.current.close();
      } catch {
        /* ignore */
      }
      micCtxRef.current = null;
    }
    setTunerStarting(false);
    setTunerOn(false);
  };

  useEffect(() => {
    return () => {
      stopTuner();
      stopRefTone();
    };
  }, []);

  const startTuner = async () => {
    if (tunerStarting || tunerOn) return;
    setTunerErr('');
    if (!navigator.mediaDevices?.getUserMedia) {
      setTunerErr('当前环境不支持麦克风采集（需 HTTPS 或本地桌面环境）');
      return;
    }
    const mySession = ++tunerSessionRef.current;
    setTunerStarting(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
      // Abort & immediately release hardware mic if user closed modal or toggled off during permission prompt!
      if (mySession !== tunerSessionRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx();
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 4096;
      src.connect(analyser);

      micStreamRef.current = stream;
      micCtxRef.current = ctx;
      setTunerStarting(false);
      setTunerOn(true);

      const buf = new Float32Array(analyser.fftSize);
      let smoothCents = 0;
      let lastMidi = -1;
      let silentFrames = 0;

      const tick = () => {
        if (mySession !== tunerSessionRef.current) return;
        analyser.getFloatTimeDomainData(buf);
        const res = detectPitchYin(buf, ctx.sampleRate, {
          minHz: 55,
          maxHz: 1400,
          threshold: 0.14,
          a4Hz: a4Ref.current,
          minRms: 0.01,
        });
        if (res && res.clarity >= 0.72) {
          silentFrames = 0;
          if (res.midi === lastMidi) {
            smoothCents = smoothCents * 0.65 + res.cents * 0.35;
          } else {
            smoothCents = res.cents;
            lastMidi = res.midi;
          }
          const mapped = midiToTympPitchInKey(res.midi, fifthsRef.current, preferFlatRef.current);
          const accSym = mapped.acc === '+' ? '♯' : mapped.acc === '-' ? '♭' : '';
          const octDiff = mapped.octave - 4;
          const octTag = octDiff > 0 ? "'".repeat(Math.min(3, octDiff)) : octDiff < 0 ? '.'.repeat(Math.min(3, -octDiff)) : '';
          setTunerReading({
            freqHz: res.freqHz,
            noteLabel: midiToNoteLabel(res.midi, preferFlatRef.current),
            midi: res.midi,
            cents: Math.round(smoothCents),
            clarity: res.clarity,
            jianpu: `${accSym}${mapped.degree}${octTag}`,
          });
        } else {
          silentFrames++;
          if (silentFrames > 22) {
            setTunerReading(null);
            lastMidi = -1;
          }
        }
        micRafRef.current = requestAnimationFrame(tick);
      };
      micRafRef.current = requestAnimationFrame(tick);
    } catch (e) {
      setTunerErr(e instanceof Error ? `无法打开麦克风：${e.message}` : '无法打开麦克风，请检查系统权限');
      stopTuner();
    }
  };

  /* ── 2. Delay / Reverb Time Calculator ──────────────────────────────────── */
  const [calcBpm, setCalcBpm] = useState(scoreContext.tempo);
  useEffect(() => {
    setCalcBpm(scoreContext.tempo);
  }, [scoreContext.tempo]);
  const delayRows = useMemo(() => computeDelayTable(calcBpm), [calcBpm]);

  /* ── 3. Diatonic Scale & Chord Progression Builder ──────────────────────── */
  const [colsPerChord, setColsPerChord] = useState(scoreContext.mcols);
  const chordAuditionCtxRef = useRef<AudioContext | null>(null);
  const chordAuditionTimerRef = useRef<number | null>(null);

  const auditionChordList = (symbols: string[], stepSec = 0.7) => {
    if (chordAuditionTimerRef.current !== null) {
      window.clearTimeout(chordAuditionTimerRef.current);
      chordAuditionTimerRef.current = null;
    }
    if (chordAuditionCtxRef.current) {
      try {
        void chordAuditionCtxRef.current.close();
      } catch {
        /* ignore */
      }
      chordAuditionCtxRef.current = null;
    }
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    chordAuditionCtxRef.current = ctx;
    const master = ctx.createGain();
    master.gain.value = 0.16;
    master.connect(ctx.destination);

    const t0 = ctx.currentTime + 0.03;
    symbols.forEach((sym, idx) => {
      const midis = parseChordToMidi(sym, 4);
      const start = t0 + idx * stepSec;
      const end = start + stepSec * 0.92;
      midis.forEach((m, ni) => {
        const osc = ctx.createOscillator();
        const env = ctx.createGain();
        osc.type = ni === 0 ? 'triangle' : 'sine';
        osc.frequency.value = 440 * Math.pow(2, (m - 69) / 12);
        env.gain.setValueAtTime(0.0001, start + ni * 0.015);
        env.gain.linearRampToValueAtTime(0.45, start + ni * 0.015 + 0.02);
        env.gain.exponentialRampToValueAtTime(0.001, end);
        osc.connect(env);
        env.connect(master);
        osc.start(start + ni * 0.015);
        osc.stop(end + 0.03);
      });
    });
    // Auto-close AudioContext cleanly after playback finishes so idle handles never accumulate
    chordAuditionTimerRef.current = window.setTimeout(() => {
      if (chordAuditionCtxRef.current === ctx) {
        chordAuditionCtxRef.current = null;
        try { void ctx.close(); } catch { /* ignore */ }
      }
    }, Math.ceil((symbols.length * stepSec + 0.35) * 1000));
  };

  useEffect(() => {
    return () => {
      if (chordAuditionTimerRef.current !== null) {
        window.clearTimeout(chordAuditionTimerRef.current);
      }
      if (chordAuditionCtxRef.current) {
        try {
          void chordAuditionCtxRef.current.close();
        } catch {
          /* ignore */
        }
      }
    };
  }, []);

  const diatonicChords = useMemo(() => {
    const qualities: Array<'maj' | 'm' | 'dim'> = ['maj', 'm', 'm', 'maj', 'maj', 'm', 'dim'];
    const romans = ['I', 'ii', 'iii', 'IV', 'V', 'vi', 'vii°'];
    return qualities.map((q, idx) => ({
      degree: idx + 1,
      roman: romans[idx],
      triad: buildChordSymbol(scoreContext.tonicPc, idx + 1, q, scoreContext.preferFlat),
      seventh: buildChordSymbol(
        scoreContext.tonicPc,
        idx + 1,
        idx === 0 || idx === 3 ? 'maj7' : idx === 4 ? '7' : 'm7',
        scoreContext.preferFlat
      ),
    }));
  }, [scoreContext]);

  const inTune = tunerReading !== null && Math.abs(tunerReading.cents) <= 5;
  const meterPct = tunerReading ? Math.max(0, Math.min(100, 50 + tunerReading.cents)) : 50;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* 1. LIVE CHROMATIC TUNER & HUM-TO-JIANPU MONITOR */}
      <div
        style={{
          padding: 12,
          borderRadius: 10,
          background: 'var(--bg-panel-alt)',
          border: '1px solid var(--border-strong)',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        }}
        data-testid="live-tuner-panel"
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <strong style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Radio size={15} /> 实时高精度调音器 & 哼唱首调简谱定音
          </strong>
          <button
            type="button"
            className={`btn btn-sm ${tunerOn ? 'btn-danger' : 'btn-primary'}`}
            disabled={tunerStarting}
            onClick={() => (tunerOn ? stopTuner() : void startTuner())}
            data-testid="tuner-toggle-btn"
          >
            {tunerOn ? <MicOff size={12} /> : <Mic size={12} />}
            {tunerStarting ? '请求麦克风中…' : tunerOn ? '关闭麦克风调音' : '开启麦克风实时调音'}
          </button>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11.5, marginLeft: 'auto' }}>
            <span>基准 A4:</span>
            <select
              className="sel-compact"
              style={{ height: 24 }}
              value={a4Hz}
              onChange={(e) => setA4Hz(parseInt(e.target.value, 10))}
            >
              {[432, 440, 442, 444].map((hz) => (
                <option key={hz} value={hz}>{hz} Hz</option>
              ))}
            </select>
          </label>
        </div>

        {tunerErr && (
          <div style={{ fontSize: 12, color: 'var(--danger)', background: 'var(--danger-soft)', padding: '6px 10px', borderRadius: 6 }}>
            {tunerErr}
          </div>
        )}

        {/* Large Visual Cent Meter + Note & Movable-Do Readout */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
            gap: 12,
            alignItems: 'center',
            padding: 12,
            borderRadius: 8,
            background: 'var(--bg-input)',
            border: `1px solid ${inTune ? 'var(--success)' : 'var(--border-subtle)'}`,
          }}
        >
          <div style={{ textAlign: 'center' }}>
            <div
              style={{
                fontSize: 34,
                fontWeight: 800,
                fontFamily: 'var(--font-mono)',
                lineHeight: 1.05,
                color: tunerReading ? (inTune ? 'var(--success)' : 'var(--text-primary)') : 'var(--text-muted)',
              }}
            >
              {tunerReading ? tunerReading.noteLabel : '--'}
            </div>
            <div style={{ fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-muted)', marginTop: 2 }}>
              {tunerReading ? `${tunerReading.freqHz.toFixed(1)} Hz` : '等待乐器或人声输入…'}
            </div>
            <div style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--accent)', marginTop: 4 }}>
              1={scoreContext.keyRoot} 简谱：{tunerReading ? tunerReading.jianpu : '--'}
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, fontFamily: 'var(--font-mono)', color: 'var(--text-muted)' }}>
              <span>♭ -50¢ (偏低)</span>
              <span style={{ color: inTune ? 'var(--success)' : 'var(--text-primary)', fontWeight: 700 }}>
                {tunerReading
                  ? inTune
                    ? `✓ 音准 (${tunerReading.cents >= 0 ? '+' : ''}${tunerReading.cents}¢)`
                    : `${tunerReading.cents >= 0 ? '+' : ''}${tunerReading.cents}¢ ${tunerReading.cents < 0 ? '偏低' : '偏高'}`
                  : '0¢'}
              </span>
              <span>+50¢ (偏高) ♯</span>
            </div>
            <div
              style={{
                position: 'relative',
                height: 20,
                borderRadius: 10,
                background: 'linear-gradient(90deg, rgba(244,63,94,0.28) 0%, rgba(245,158,11,0.22) 35%, rgba(16,185,129,0.35) 50%, rgba(245,158,11,0.22) 65%, rgba(244,63,94,0.28) 100%)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              {/* Center 0-cent tick */}
              <div style={{ position: 'absolute', left: '50%', top: 0, bottom: 0, width: 2, background: 'var(--success)', transform: 'translateX(-1px)' }} />
              {/* Live pitch needle */}
              <div
                style={{
                  position: 'absolute',
                  left: `${meterPct}%`,
                  top: -2,
                  bottom: -2,
                  width: 8,
                  borderRadius: 4,
                  background: tunerReading ? (inTune ? 'var(--success)' : 'var(--mode-aux)') : 'var(--text-muted)',
                  transform: 'translateX(-4px)',
                  transition: 'left 0.06s linear',
                  boxShadow: '0 0 6px rgba(0,0,0,0.4)',
                }}
              />
            </div>

            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
              <button
                type="button"
                className="btn btn-sm btn-ghost-border"
                disabled={!tunerReading}
                onClick={() => {
                  if (tunerReading) setHumDraft((prev) => [...prev, tunerReading.jianpu]);
                }}
              >
                <PlusCircle size={11} /> 捕获当前简谱音
              </button>
              {humDraft.length > 0 && (
                <>
                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--text-primary)' }}>
                    {humDraft.join(' ')}
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost-border"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(humDraft.join('   '));
                        showToast('已复制哼唱简谱草稿', 'success');
                      } catch {
                        showToast('当前环境不允许自动剪贴板写入，请手动复制', 'warn');
                      }
                    }}
                  >
                    <Copy size={11} /> 复制
                  </button>
                  <button type="button" className="btn btn-sm btn-ghost-border" onClick={() => setHumDraft([])}>
                    清空
                  </button>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Standard Reference Tone Generator (for guitar / vocal ear tuning) */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap', fontSize: 11.5 }}>
          <span style={{ color: 'var(--text-muted)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <Volume2 size={12} /> 校音参考音:
          </span>
          {REF_TONES.map((rt) => (
            <button
              key={rt.midi}
              type="button"
              className={`btn btn-sm ${activeRefMidi === rt.midi ? 'btn-primary' : 'btn-ghost-border'}`}
              onClick={() => toggleRefTone(rt.midi)}
              title={rt.desc}
            >
              {activeRefMidi === rt.midi ? <Square size={10} /> : <Play size={10} />} {rt.label}
            </button>
          ))}
        </div>
      </div>

      {/* 2. DIATONIC CHORD PROGRESSION BUILDER & SCALE REFERENCE */}
      <div
        style={{
          padding: 12,
          borderRadius: 10,
          background: 'var(--bg-panel-alt)',
          border: '1px solid var(--border-subtle)',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <strong style={{ fontSize: 12.5, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Music2 size={14} /> 顺阶和弦参考 & 经典编曲和弦进行生成器（当前调：1={scoreContext.keyRoot}）
          </strong>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11.5 }}>
            <span>每和弦占位:</span>
            <select
              className="sel-compact"
              style={{ height: 24 }}
              value={colsPerChord}
              onChange={(e) => setColsPerChord(parseInt(e.target.value, 10))}
            >
              <option value={Math.max(4, Math.floor(scoreContext.mcols / 2))}>半小节 ({Math.max(4, Math.floor(scoreContext.mcols / 2))} 列)</option>
              <option value={scoreContext.mcols}>1 小节 ({scoreContext.mcols} 列)</option>
              <option value={scoreContext.mcols * 2}>2 小节 ({scoreContext.mcols * 2} 列)</option>
            </select>
          </label>
        </div>

        {/* 7 Diatonic Scale Chords (responsive auto-fit so 360px phones never clip) */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(76px, 1fr))', gap: 6 }}>
          {diatonicChords.map((dc) => (
            <div
              key={dc.degree}
              style={{
                padding: '6px 4px',
                borderRadius: 6,
                background: 'var(--bg-panel)',
                border: '1px solid var(--border-subtle)',
                textAlign: 'center',
                display: 'flex',
                flexDirection: 'column',
                gap: 3,
              }}
            >
              <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                {dc.degree} · {dc.roman}
              </span>
              <button
                type="button"
                className="btn btn-sm btn-ghost-border"
                style={{ fontWeight: 700, justifyContent: 'center' }}
                onClick={() => auditionChordList([dc.triad], 0.9)}
                title={`试听 ${dc.triad}`}
              >
                {dc.triad}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                style={{ fontSize: 10.5, justifyContent: 'center', color: 'var(--text-secondary)' }}
                onClick={() => auditionChordList([dc.seventh], 0.9)}
                title={`试听 ${dc.seventh}`}
              >
                {dc.seventh}
              </button>
            </div>
          ))}
        </div>

        {/* Progression Presets */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 8 }}>
          {PROGRESSION_PRESETS.map((pr) => {
            const concertChords = pr.degrees.map((d) =>
              buildChordSymbol(scoreContext.tonicPc, d.deg, d.quality, scoreContext.preferFlat, d.flatRoot)
            );
            // When score uses default `chord_follow=1` (no `~` on `|=Key`), C99 transposes C-relative chords automatically!
            const writeChords = scoreContext.chordFollow
              ? pr.degrees.map((d) => buildChordSymbol(0, d.deg, d.quality, false, d.flatRoot))
              : concertChords;
            return (
              <div
                key={pr.id}
                style={{
                  padding: 8,
                  borderRadius: 6,
                  background: 'var(--bg-panel)',
                  border: '1px solid var(--border-subtle)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 5,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11.5 }}>
                  <strong>{pr.name}</strong>
                  <span className="badge">{pr.style}</span>
                </div>
                <div style={{ fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--accent)', fontWeight: 600 }}>
                  {concertChords.join('  →  ')}
                </div>
                <div style={{ display: 'flex', gap: 6, marginTop: 2 }}>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost-border"
                    onClick={() => auditionChordList(concertChords, 0.65)}
                  >
                    <Play size={11} /> 试听进行
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={!content.trim()}
                    onClick={() => {
                      const tx = buildInsertChordProgressionTransaction(content, ast, caret, writeChords, colsPerChord);
                      if (!tx) {
                        showToast('无法写入和弦行，请先打开乐谱', 'warn');
                        return;
                      }
                      commitTransaction(tx);
                      showToast(
                        scoreContext.chordFollow
                          ? `已按首调和弦规则写入 ${writeChords.join(' - ')}（实听 ${concertChords.join(' - ')}，可 Ctrl+Z 撤销）`
                          : `已写入 ${writeChords.join(' - ')} 至 chords 行（可 Ctrl+Z 撤销）`,
                        'success'
                      );
                    }}
                  >
                    <PlusCircle size={11} /> 写入 chords 行
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* 3. BPM <-> DELAY / REVERB TIME CALCULATOR */}
      <div
        style={{
          padding: 12,
          borderRadius: 10,
          background: 'var(--bg-panel-alt)',
          border: '1px solid var(--border-subtle)',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <strong style={{ fontSize: 12.5, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Clock size={14} /> 曲速 ↔ 延迟 (Delay) / 混响 (Reverb) / LFO 时值换算表
          </strong>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11.5 }}>
            <span>BPM:</span>
            <input
              type="number"
              min={20}
              max={360}
              step={0.5}
              value={calcBpm}
              onChange={(e) => setCalcBpm(Math.max(20, parseFloat(e.target.value) || 120))}
              style={{ width: 72, height: 26 }}
            />
          </label>
        </div>

        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11.5, fontFamily: 'var(--font-mono)' }}>
            <thead>
              <tr style={{ color: 'var(--text-muted)', borderBottom: '1px solid var(--border-subtle)', textAlign: 'left' }}>
                <th style={{ padding: '4px 6px' }}>音符时值</th>
                <th style={{ padding: '4px 6px' }}>标准 (ms)</th>
                <th style={{ padding: '4px 6px' }}>附点 (ms)</th>
                <th style={{ padding: '4px 6px' }}>三连音 (ms)</th>
                <th style={{ padding: '4px 6px' }}>LFO (Hz)</th>
              </tr>
            </thead>
            <tbody>
              {delayRows.map((r) => (
                <tr key={r.note} style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                  <td style={{ padding: '5px 6px', fontFamily: 'var(--font-sans)' }}>{r.note}</td>
                  {[r.normalMs, r.dottedMs, r.tripletMs].map((val, idx) => (
                    <td key={idx} style={{ padding: '5px 6px' }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        style={{ height: 22, padding: '0 6px', fontFamily: 'var(--font-mono)' }}
                        title="点击复制毫秒值"
                        onClick={async () => {
                          try {
                            await navigator.clipboard.writeText(String(val));
                            showToast(`已复制 ${val} ms`, 'info');
                          } catch {
                            showToast(`时值：${val} ms（当前环境不支持自动剪贴板写入）`, 'info');
                          }
                        }}
                      >
                        {val} ms
                      </button>
                    </td>
                  ))}
                  <td style={{ padding: '5px 6px', color: 'var(--text-secondary)' }}>{r.lfoHz} Hz</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
          常用混响参考（按 {calcBpm} BPM）：人声 Pre-delay 约{' '}
          <strong>{(delayRows[5]?.normalMs ?? 31.3).toFixed(1)} ms</strong>（1/32） · 棚内 Decay 约{' '}
          <strong>{((delayRows[1]?.normalMs ?? 1000) / 1000).toFixed(2)} s</strong>（1/2） · 音乐厅 Decay 约{' '}
          <strong>{((delayRows[0]?.normalMs ?? 2000) / 1000).toFixed(2)} s</strong>（1/1）
        </div>
      </div>
    </div>
  );
};
