import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Copy, Cpu, Music, Play, PlusCircle, Square, Wand2 } from 'lucide-react';
import { audioToolsApi } from '../../../api/client';
import { encodeMonoWav16, mixToMono, resampleMonoLinear } from '../../../audio/dspAudioTools';
import {
  buildInsertNotesGroupTransaction,
  generateTympFromNotes,
  type NotesToTympMode,
} from '../../../audio/notesToTymp';
import { midiToNoteLabel, type DetectedChordEvent, type TranscribedNote } from '../../../audio/pitchTranscription';
import { audioToolsWorker } from '../../../workers/audioToolsClient';
import { useStudioStore } from '../../../store/studioStore';
import { KEY_PRESET_LIST, type LoadedAudioAsset } from './sharedAudio';

interface TranscribeTabProps {
  audio: LoadedAudioAsset | null;
  initialSourceMode: 'vocal' | 'piano';
  syncedBpm: number;
  syncedBeats: number;
  syncedBeatType: number;
  syncedKey: string;
  syncedFifths: number;
  onInserted?: () => void;
}

export const TranscribeTab: React.FC<TranscribeTabProps> = ({
  audio,
  initialSourceMode,
  syncedBpm,
  syncedBeats,
  syncedBeatType,
  syncedKey,
  syncedFifths,
  onInserted,
}) => {
  const ast = useStudioStore((s) => s.ast);
  const content = useStudioStore((s) => s.content);
  const commitTransaction = useStudioStore((s) => s.commitTransaction);
  const showToast = useStudioStore((s) => s.showToast);

  const [sourceMode, setSourceMode] = useState<'vocal' | 'piano' | 'basic-pitch'>(initialSourceMode);
  const [outputMode, setOutputMode] = useState<NotesToTympMode>('melody');
  const [bpm, setBpm] = useState(syncedBpm || 120);
  const [beats, setBeats] = useState(syncedBeats || 4);
  const [beatType, setBeatType] = useState(syncedBeatType || 4);
  const [keyName, setKeyName] = useState(syncedKey || 'C');
  const [fifths, setFifths] = useState(syncedFifths || 0);
  const [grid, setGrid] = useState<8 | 16>(8);
  const [offsetMs, setOffsetMs] = useState(0);
  const [octaveShift, setOctaveShift] = useState(0);
  const [sensitivity, setSensitivity] = useState(0.55);
  const [preferFlat, setPreferFlat] = useState(false);

  const [busy, setBusy] = useState(false);
  const [progressPct, setProgressPct] = useState(0);
  const [progressStage, setProgressStage] = useState('');
  const [err, setErr] = useState('');
  const [notes, setNotes] = useState<TranscribedNote[]>([]);
  const [chords, setChords] = useState<DetectedChordEvent[]>([]);
  const [tuningCents, setTuningCents] = useState(0);
  const [hasBasicPitch, setHasBasicPitch] = useState(false);

  // Playback preview of transcribed notes (optionally overlaid with original audio)
  const [auditioning, setAuditioning] = useState(false);
  const [mixOriginal, setMixOriginal] = useState(true);
  const playCtxRef = useRef<AudioContext | null>(null);
  const playTimerRef = useRef<number | null>(null);
  const rollCanvasRef = useRef<HTMLCanvasElement>(null);
  const bpAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    setSourceMode(initialSourceMode);
  }, [initialSourceMode]);

  useEffect(() => {
    if (syncedBpm > 0) setBpm(syncedBpm);
  }, [syncedBpm]);

  useEffect(() => {
    if (syncedBeats > 0 && syncedBeatType > 0) {
      setBeats(syncedBeats);
      setBeatType(syncedBeatType);
    }
  }, [syncedBeats, syncedBeatType]);

  useEffect(() => {
    if (syncedKey) {
      setKeyName(syncedKey);
      setFifths(syncedFifths);
    }
  }, [syncedKey, syncedFifths]);

  useEffect(() => {
    void audioToolsApi
      .status(false)
      .then((st) => {
        setHasBasicPitch(Boolean(st.available && st.models.some((m) => (m.id === 'basic-pitch-onnx' || m.category === 'transcribe') && m.installed)));
      })
      .catch(() => setHasBasicPitch(false));
  }, []);

  const stopAudition = () => {
    if (playTimerRef.current !== null) {
      window.clearTimeout(playTimerRef.current);
      playTimerRef.current = null;
    }
    if (playCtxRef.current) {
      try {
        void playCtxRef.current.close();
      } catch {
        /* ignore */
      }
      playCtxRef.current = null;
    }
    setAuditioning(false);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopAudition();
      bpAbortRef.current?.abort();
      audioToolsWorker.cancelAll();
    };
  }, []);

  const generated = useMemo(() => {
    if (notes.length === 0) return null;
    return generateTympFromNotes(notes, {
      bpm,
      beats,
      beatType,
      fifths,
      keyName,
      grid,
      offsetSec: offsetMs / 1000,
      preferFlat,
      mode: outputMode,
      chords,
      octaveShift,
      useDottedQuarterTempo: beatType === 8 && beats % 3 === 0,
    });
  }, [notes, chords, bpm, beats, beatType, fifths, keyName, grid, offsetMs, preferFlat, outputMode, octaveShift]);

  // Draw crisp Canvas Piano Roll preview of detected notes
  useEffect(() => {
    const canvas = rollCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#0f131c';
    ctx.fillRect(0, 0, w, h);

    if (notes.length === 0) {
      ctx.fillStyle = '#6b7280';
      ctx.font = '12px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('点击「开始提取音符」后将在此显示钢琴卷帘与可编辑 .tymp 音符组', w / 2, h / 2);
      return;
    }

    let minMidi = 127;
    let maxMidi = 0;
    let maxSec = 1;
    for (const nt of notes) {
      if (nt.midi < minMidi) minMidi = nt.midi;
      if (nt.midi > maxMidi) maxMidi = nt.midi;
      if (nt.endSec > maxSec) maxSec = nt.endSec;
    }
    minMidi = Math.max(24, minMidi - 2);
    maxMidi = Math.min(108, maxMidi + 2);
    const spanMidi = Math.max(12, maxMidi - minMidi + 1);
    const rowH = h / spanMidi;
    const secW = (w - 36) / Math.max(2, maxSec);

    // Beat vertical lines
    const beatSec = 60 / Math.max(20, bpm);
    const barSec = beatSec * beats * (4 / beatType);
    for (let t = Math.max(0, offsetMs / 1000); t <= maxSec; t += beatSec) {
      const x = 36 + t * secW;
      const isBar = Math.abs(((t - offsetMs / 1000) % Math.max(0.01, barSec))) < 0.02;
      ctx.strokeStyle = isBar ? 'rgba(148,163,184,0.35)' : 'rgba(148,163,184,0.12)';
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }

    // Pitch labels on left gutter
    ctx.font = '9.5px monospace';
    ctx.textAlign = 'right';
    for (let m = minMidi; m <= maxMidi; m++) {
      if (m % 12 === 0 || m === minMidi || m === maxMidi) {
        const y = h - (m - minMidi + 0.5) * rowH;
        ctx.fillStyle = '#94a3b8';
        ctx.fillText(midiToNoteLabel(m, preferFlat), 32, y + 3);
      }
    }

    // Detected note bars
    for (const nt of notes) {
      const x = 36 + nt.startSec * secW;
      const nw = Math.max(3, (nt.endSec - nt.startSec) * secW);
      const y = h - (nt.midi - minMidi + 1) * rowH;
      const alpha = Math.max(0.45, Math.min(1, nt.confidence));
      ctx.fillStyle = nt.midi >= 60 ? `rgba(99, 102, 241, ${alpha})` : `rgba(16, 185, 129, ${alpha})`;
      ctx.fillRect(x, y + 1, nw, Math.max(3, rowH - 2));
    }
  }, [notes, bpm, beats, beatType, offsetMs, preferFlat]);

  const runTranscription = async () => {
    if (!audio) {
      showToast('请先在顶部加载一段人声或钢琴音频', 'warn');
      return;
    }
    stopAudition();
    setBusy(true);
    setErr('');
    setProgressPct(8);
    setProgressStage('准备音频分析…');

    try {
      if (sourceMode === 'basic-pitch') {
        const ac = new AbortController();
        bpAbortRef.current = ac;
        // Basic Pitch consumes 22,050 Hz mono (~4.4x-8.7x smaller than raw 48/96 kHz stereo WAV!)
        const mono = mixToMono(audio.left, audio.right);
        const mono22k = resampleMonoLinear(mono, audio.sampleRate, 22050);
        const estBytes = 44 + mono22k.length * 2;
        if (estBytes > 64 * 1024 * 1024) {
          throw new Error('待上传音频超过 64 MiB 上限，请先裁剪或改用内置转谱模式');
        }
        const wav = encodeMonoWav16(mono22k, 22050);
        setProgressPct(35);
        setProgressStage('Basic Pitch ONNX 复音推理中…');
        const res = await audioToolsApi.transcribeBasicPitch(wav, {
          onset: 0.65 - sensitivity * 0.3,
          frame: 0.5 - sensitivity * 0.3,
          minMs: 65,
          signal: ac.signal,
        });
        if (!mountedRef.current) return;
        setNotes(res.notes);
        setChords([]);
        setTuningCents(0);
        setProgressPct(100);
        showToast(`Basic Pitch 提取到 ${res.notes.length} 个音符`, 'success');
      } else if (sourceMode === 'vocal') {
        const res = await audioToolsWorker.transcribeVocal(
          audio.left,
          audio.right,
          audio.sampleRate,
          { minNoteMs: 70, rmsThreshold: Math.max(0.005, 0.03 - sensitivity * 0.025) },
          (pct, stage) => {
            if (mountedRef.current) {
              setProgressPct(pct);
              setProgressStage(stage);
            }
          }
        );
        if (!mountedRef.current) return;
        setNotes(res.notes);
        setChords([]);
        setTuningCents(res.tuningOffsetCents);
        showToast(`人声提取到 ${res.notes.length} 个音符（自动音准校准 ${res.tuningOffsetCents >= 0 ? '+' : ''}${res.tuningOffsetCents}¢）`, 'success');
      } else {
        const barSec = (60 / Math.max(20, bpm)) * beats * (4 / beatType);
        const res = await audioToolsWorker.transcribePiano(
          audio.left,
          audio.right,
          audio.sampleRate,
          {
            sensitivity,
            maxPolyphony: 4,
            chordWindowSec: Math.max(0.5, barSec * 0.5),
            preferFlat,
          },
          (pct, stage) => {
            if (mountedRef.current) {
              setProgressPct(pct);
              setProgressStage(stage);
            }
          }
        );
        if (!mountedRef.current) return;
        setNotes(res.notes);
        setChords(res.chords);
        setTuningCents(0);
        showToast(`钢琴提取到 ${res.notes.length} 个音符、${res.chords.length} 个和弦`, 'success');
      }
    } catch (e) {
      if (mountedRef.current) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      bpAbortRef.current = null;
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleCancelTranscribe = () => {
    bpAbortRef.current?.abort();
    audioToolsWorker.cancelAll(new Error('已取消音符提取'));
    setBusy(false);
    setProgressStage('');
  };

  const toggleAudition = () => {
    if (auditioning) {
      stopAudition();
      return;
    }
    if (notes.length === 0) return;
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    playCtxRef.current = ctx;
    const t0 = ctx.currentTime + 0.05;

    let maxDur = 0;
    if (mixOriginal && audio && audio.left.length > 0) {
      const buf = ctx.createBuffer(2, audio.left.length, audio.sampleRate);
      buf.copyToChannel(new Float32Array(audio.left), 0);
      buf.copyToChannel(new Float32Array(audio.right), 1);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const g = ctx.createGain();
      g.gain.value = 0.35;
      src.connect(g);
      g.connect(ctx.destination);
      src.start(t0);
      maxDur = Math.max(maxDur, audio.durationSec);
    }

    const master = ctx.createGain();
    master.gain.value = 0.25;
    master.connect(ctx.destination);

    // Schedule clean triangle synth notes for instant ear comparison
    const capNotes = notes.slice(0, 600);
    for (const nt of capNotes) {
      const osc = ctx.createOscillator();
      const env = ctx.createGain();
      osc.type = 'triangle';
      const midi = nt.midi + octaveShift * 12;
      osc.frequency.value = 440 * Math.pow(2, (midi - 69) / 12);
      const s = t0 + Math.max(0, nt.startSec);
      const e = t0 + Math.max(nt.startSec + 0.04, nt.endSec);
      env.gain.setValueAtTime(0.0001, s);
      env.gain.linearRampToValueAtTime(0.6, s + 0.012);
      env.gain.exponentialRampToValueAtTime(0.001, e);
      osc.connect(env);
      env.connect(master);
      osc.start(s);
      osc.stop(e + 0.02);
      if (nt.endSec > maxDur) maxDur = nt.endSec;
    }

    setAuditioning(true);
    playTimerRef.current = window.setTimeout(() => stopAudition(), Math.min(125_000, Math.ceil((maxDur + 0.3) * 1000)));
  };

  const handleInsertIntoScore = () => {
    if (!generated) return;
    if (!content.trim()) {
      showToast('请先打开或新建一个 .tymp 乐谱文件，或直接复制生成的音符组', 'warn');
      return;
    }
    const tx = buildInsertNotesGroupTransaction(content, ast, generated.groupText);
    commitTransaction(tx);
    showToast(`已将 ${generated.melodyNoteCount} 个音符插入当前乐谱末尾（可 Ctrl+Z 撤销）`, 'success');
    onInserted?.();
  };

  const handleCopy = async () => {
    if (!generated) return;
    try {
      await navigator.clipboard.writeText(generated.groupText);
      showToast('已复制 .tymp 音符组到剪贴板', 'success');
    } catch {
      showToast('复制失败，请手动全选文本框内容复制', 'warn');
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {/* Controls Grid */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))',
          gap: 8,
          padding: 10,
          borderRadius: 8,
          background: 'var(--bg-panel-alt)',
          border: '1px solid var(--border-subtle)',
          fontSize: 11.5,
        }}
      >
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span style={{ color: 'var(--text-secondary)', fontWeight: 600 }}>音源识别模式</span>
          <select
            className="sel-compact"
            style={{ height: 28 }}
            value={sourceMode}
            onChange={(e) => setSourceMode(e.target.value as typeof sourceMode)}
          >
            <option value="vocal">🎤 人声单音旋律 (YIN)</option>
            <option value="piano">🎹 钢琴声复音 + 和弦 (DSP)</option>
            {hasBasicPitch && <option value="basic-pitch">✨ Basic Pitch ONNX (高精度复音)</option>}
          </select>
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span style={{ color: 'var(--text-secondary)', fontWeight: 600 }}>输出 .tymp 结构</span>
          <select
            className="sel-compact"
            style={{ height: 28 }}
            value={outputMode}
            onChange={(e) => setOutputMode(e.target.value as NotesToTympMode)}
          >
            <option value="melody">单轨主旋律 (Melody)</option>
            <option value="melody-bass">主旋律 + 低音伴奏 (双声部)</option>
            <option value="melody-chords">主旋律 + 自动和弦轨 (chords:)</option>
          </select>
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span style={{ color: 'var(--text-secondary)', fontWeight: 600 }}>曲速 BPM / 拍号</span>
          <div style={{ display: 'flex', gap: 4 }}>
            <input
              type="number"
              min={30}
              max={300}
              step={0.5}
              value={bpm}
              onChange={(e) => setBpm(Math.max(30, parseFloat(e.target.value) || 120))}
              style={{ width: 66, height: 28 }}
            />
            <select
              className="sel-compact"
              style={{ flex: 1, height: 28 }}
              value={`${beats}/${beatType}`}
              onChange={(e) => {
                const [b, bt] = e.target.value.split('/').map(Number);
                setBeats(b);
                setBeatType(bt);
              }}
            >
              {['4/4', '3/4', '6/8', '2/4', '5/4', '7/8'].map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
          </div>
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span style={{ color: 'var(--text-secondary)', fontWeight: 600 }}>目标首调调号</span>
          <select
            className="sel-compact"
            style={{ height: 28 }}
            value={`${keyName}|${fifths}`}
            onChange={(e) => {
              const [k, f] = e.target.value.split('|');
              setKeyName(k);
              setFifths(parseInt(f, 10) || 0);
              setPreferFlat(k.startsWith('b') || parseInt(f, 10) < 0);
            }}
          >
            {KEY_PRESET_LIST.map((kp) => (
              <option key={kp.tympKey} value={`${kp.tympKey}|${kp.fifths}`}>
                {kp.label}
              </option>
            ))}
          </select>
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span style={{ color: 'var(--text-secondary)', fontWeight: 600 }}>量化网格 / 八度偏移</span>
          <div style={{ display: 'flex', gap: 4 }}>
            <select className="sel-compact" style={{ flex: 1, height: 28 }} value={grid} onChange={(e) => setGrid(Number(e.target.value) as 8 | 16)}>
              <option value={8}>1/8 音符 (稳健)</option>
              <option value={16}>1/16 音符 (精细)</option>
            </select>
            <select className="sel-compact" style={{ width: 64, height: 28 }} value={octaveShift} onChange={(e) => setOctaveShift(parseInt(e.target.value, 10))}>
              <option value={-1}>-1 Oct</option>
              <option value={0}>0 Oct</option>
              <option value={1}>+1 Oct</option>
            </select>
          </div>
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span style={{ color: 'var(--text-secondary)', fontWeight: 600 }}>
            灵敏度 {Math.round(sensitivity * 100)}% · 起拍偏移 {offsetMs}ms
          </span>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <input
              type="range"
              min={0.2}
              max={0.9}
              step={0.05}
              value={sensitivity}
              onChange={(e) => setSensitivity(parseFloat(e.target.value))}
              style={{ flex: 1 }}
            />
            <input
              type="number"
              step={10}
              value={offsetMs}
              onChange={(e) => setOffsetMs(parseInt(e.target.value, 10) || 0)}
              style={{ width: 58, height: 26 }}
              title="首拍起音时间偏移 (ms)"
            />
          </div>
        </label>
      </div>

      {/* Action Bar */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={!audio || busy}
          onClick={() => void runTranscription()}
          data-testid="transcribe-run-btn"
        >
          <Wand2 size={12} /> {busy ? `识别中 ${progressPct}%…` : '开始提取音符组'}
        </button>
        {busy && (
          <button type="button" className="btn btn-sm btn-danger" onClick={handleCancelTranscribe}>
            取消
          </button>
        )}
        {notes.length > 0 && (
          <>
            <button type="button" className="btn btn-sm btn-ghost-border" onClick={toggleAudition}>
              {auditioning ? <Square size={11} /> : <Play size={11} />} {auditioning ? '停止对照试听' : '试听提取结果'}
            </button>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11.5 }}>
              <input type="checkbox" checked={mixOriginal} onChange={(e) => setMixOriginal(e.target.checked)} />
              叠加原音频对照
            </label>
            <span style={{ fontSize: 11, color: 'var(--text-muted)', marginLeft: 'auto', fontFamily: 'var(--font-mono)' }}>
              {notes.length} 音符{chords.length > 0 ? ` · ${chords.length} 和弦` : ''}
              {tuningCents !== 0 ? ` · 校准 ${tuningCents > 0 ? '+' : ''}${tuningCents}¢` : ''}
            </span>
          </>
        )}
        {!hasBasicPitch && sourceMode === 'piano' && (
          <span style={{ fontSize: 11, color: 'var(--text-muted)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <Cpu size={11} /> 提示：可在「分轨」页按需安装 Basic Pitch ONNX (17 MB) 获得更高复音精度
          </span>
        )}
      </div>

      {busy && (
        <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
          {progressStage} ({progressPct}%)
        </div>
      )}
      {err && (
        <div style={{ padding: '7px 10px', borderRadius: 6, background: 'var(--danger-soft)', color: 'var(--danger)', fontSize: 12 }}>
          {err}
        </div>
      )}

      {/* Piano Roll Preview */}
      <canvas
        ref={rollCanvasRef}
        width={820}
        height={138}
        style={{
          width: '100%',
          height: 138,
          borderRadius: 6,
          border: '1px solid var(--border-subtle)',
          display: 'block',
        }}
      />

      {/* Generated .tymp Note Group Output */}
      {generated && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 12, fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <Music size={13} /> 生成的 `.tymp` 音符组（{generated.measureCount} 小节 · 符合 §11 递进八度与上方附加行规范）
            </span>
            <div style={{ display: 'flex', gap: 6, marginLeft: 'auto' }}>
              <button type="button" className="btn btn-sm btn-ghost-border" onClick={() => void handleCopy()}>
                <Copy size={11} /> 复制音符组
              </button>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={handleInsertIntoScore}
                data-testid="transcribe-insert-btn"
              >
                <PlusCircle size={12} /> 插入当前乐谱末尾
              </button>
            </div>
          </div>
          <textarea
            readOnly
            value={generated.groupText}
            rows={8}
            style={{
              width: '100%',
              fontFamily: 'var(--font-mono)',
              fontSize: 11,
              lineHeight: 1.45,
              whiteSpace: 'pre',
              overflowX: 'auto',
              background: 'var(--bg-input)',
              color: 'var(--text-primary)',
              border: '1px solid var(--border-subtle)',
              borderRadius: 6,
              padding: 8,
            }}
          />
        </div>
      )}
    </div>
  );
};
