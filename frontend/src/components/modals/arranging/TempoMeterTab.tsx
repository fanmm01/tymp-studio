import React, { useEffect, useRef, useState } from 'react';
import { Activity, Check, Hand, Play, RotateCcw, Square, Sparkles } from 'lucide-react';
import { buildApplyTempoMeterKeyTransaction } from '../../../audio/notesToTymp';
import { TapTempoTracker, type TapTempoSnapshot, type TempoMeterKeyResult } from '../../../audio/tempoMeterDetect';
import { audioToolsWorker } from '../../../workers/audioToolsClient';
import { useStudioStore } from '../../../store/studioStore';
import { KEY_PRESET_LIST, type LoadedAudioAsset } from './sharedAudio';

interface TempoMeterTabProps {
  audio: LoadedAudioAsset | null;
  active: boolean;
  onSyncToTranscribe: (params: { bpm: number; beats: number; beatType: number; keyName: string; fifths: number }) => void;
}

export const TempoMeterTab: React.FC<TempoMeterTabProps> = ({ audio, active, onSyncToTranscribe }) => {
  const ast = useStudioStore((s) => s.ast);
  const content = useStudioStore((s) => s.content);
  const caret = useStudioStore((s) => s.caret);
  const commitTransaction = useStudioStore((s) => s.commitTransaction);
  const showToast = useStudioStore((s) => s.showToast);

  // Auto-detect state
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<TempoMeterKeyResult | null>(null);
  const [err, setErr] = useState('');

  // Editable target values to verify & write into score
  const [bpm, setBpm] = useState(120);
  const [beats, setBeats] = useState(4);
  const [beatType, setBeatType] = useState(4);
  const [keyName, setKeyName] = useState('C');
  const [fifths, setFifths] = useState(0);
  const [phaseMs, setPhaseMs] = useState(0);
  const [useVbr, setUseVbr] = useState(false);
  const [applyBpm, setApplyBpm] = useState(true);
  const [applyMeter, setApplyMeter] = useState(true);
  const [applyKey, setApplyKey] = useState(false);

  // Tap Tempo state
  const trackerRef = useRef(new TapTempoTracker());
  const [tapSnap, setTapSnap] = useState<TapTempoSnapshot>(() => trackerRef.current.snapshot());
  const [tapFlash, setTapFlash] = useState<'none' | 'beat' | 'accent'>('none');

  // Click-track verification playback (Audio + synced metronome clicks)
  const [verifying, setVerifying] = useState(false);
  const playCtxRef = useRef<AudioContext | null>(null);
  const playTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  const stopVerify = () => {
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
    setVerifying(false);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopVerify();
      audioToolsWorker.cancelAll();
    };
  }, []);

  // Keyboard shortcuts when Tempo tab is open: Space = beat tap, Enter / KeyA = accented beat 1 tap
  const triggerTap = (accent: boolean) => {
    const snap = trackerRef.current.tap(performance.now(), accent);
    setTapSnap(snap);
    setTapFlash(accent ? 'accent' : 'beat');
    window.setTimeout(() => setTapFlash('none'), 120);
    if (snap.bpm) setBpm(snap.bpm);
    if (snap.inferredBeats && snap.inferredBeatType && (16 * snap.inferredBeats) % snap.inferredBeatType === 0) {
      setBeats(snap.inferredBeats);
      setBeatType(snap.inferredBeatType);
    }
  };

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
      if (useStudioStore.getState().modal !== 'arranging-tools') return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      const testId = target?.getAttribute?.('data-testid') || '';
      // Avoid hijacking Enter/Space on unrelated buttons (only allow on the two tap pads themselves)
      if (tag === 'BUTTON' && testId !== 'tap-accent-btn' && testId !== 'tap-beat-btn') return;
      if (e.code === 'Space') {
        e.preventDefault();
        e.stopPropagation();
        triggerTap(false);
      } else if (e.code === 'Enter' || e.code === 'KeyA') {
        e.preventDefault();
        e.stopPropagation();
        triggerTap(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active]);

  const runAutoDetect = async () => {
    if (!audio) {
      showToast('请先在顶部加载一段音频文件', 'warn');
      return;
    }
    stopVerify();
    setBusy(true);
    setErr('');
    try {
      const res = await audioToolsWorker.detectTempoMeterKey(audio.left, audio.right, audio.sampleRate);
      if (!mountedRef.current) return;
      setResult(res);
      setBpm(res.bpm);
      setBeats(res.beats);
      setBeatType(res.beatType);
      setUseVbr(res.beatType === 8 && res.beats % 3 === 0);
      setKeyName(res.key.tympKey);
      setFifths(res.key.fifths);
      setPhaseMs(Math.round(res.phaseSec * 1000));
      setApplyKey(true);
      showToast(`识别完成：${res.bpm} BPM · ${res.meterLabel} · ${res.key.keyLabel}`, 'success');
    } catch (e) {
      if (mountedRef.current) setErr(e instanceof Error ? e.message : String(e));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const toggleClickVerify = () => {
    if (verifying) {
      stopVerify();
      return;
    }
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    playCtxRef.current = ctx;
    const t0 = ctx.currentTime + 0.06;
    const auditionDur = audio ? Math.min(20, audio.durationSec) : 12;

    if (audio && audio.left.length > 0) {
      const maxSamples = Math.min(audio.left.length, Math.floor(audio.sampleRate * auditionDur));
      const buf = ctx.createBuffer(2, maxSamples, audio.sampleRate);
      buf.copyToChannel(new Float32Array(audio.left.subarray(0, maxSamples)), 0);
      buf.copyToChannel(new Float32Array(audio.right.subarray(0, maxSamples)), 1);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const g = ctx.createGain();
      g.gain.value = 0.65;
      src.connect(g);
      g.connect(ctx.destination);
      src.start(t0);
    }

    // Schedule high/low click track over auditionDur
    const beatSec = 60 / Math.max(25, bpm);
    const startPhase = Math.max(0, phaseMs / 1000);
    let idx = 0;
    for (let t = startPhase; t < auditionDur; t += beatSec) {
      const isDownbeat = idx % Math.max(1, beats) === 0;
      const osc = ctx.createOscillator();
      const env = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.value = isDownbeat ? 1320 : 880;
      const at = t0 + t;
      env.gain.setValueAtTime(0.0001, at);
      env.gain.linearRampToValueAtTime(isDownbeat ? 0.55 : 0.3, at + 0.003);
      env.gain.exponentialRampToValueAtTime(0.0001, at + 0.045);
      osc.connect(env);
      env.connect(ctx.destination);
      osc.start(at);
      osc.stop(at + 0.05);
      idx++;
    }

    setVerifying(true);
    playTimerRef.current = window.setTimeout(() => stopVerify(), Math.ceil((auditionDur + 0.2) * 1000));
  };

  const applyToScore = (target: 'score-start' | 'caret') => {
    if (!content.trim()) {
      showToast('当前没有已打开的 .tymp 乐谱', 'warn');
      return;
    }
    const tx = buildApplyTempoMeterKeyTransaction(content, ast, caret, {
      bpm: applyBpm ? bpm : undefined,
      useDottedQuarterTempo: useVbr,
      beats: applyMeter ? beats : undefined,
      beatType: applyMeter ? beatType : undefined,
      tympKey: applyKey ? keyName : undefined,
      target,
    });
    if (!tx) {
      showToast('请至少勾选一项要写入乐谱的参数（BPM / 拍号 / 调号）', 'warn');
      return;
    }
    commitTransaction(tx);
    showToast(`${tx.label}（可 Ctrl+Z 撤销）`, 'success');
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {/* Section 1: Automatic Detection from Audio */}
      <div
        style={{
          padding: 10,
          borderRadius: 8,
          background: 'var(--bg-panel-alt)',
          border: '1px solid var(--border-subtle)',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <strong style={{ fontSize: 12.5, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <Activity size={14} /> 音频自动识别（曲速 BPM + 拍号 + 调号）
          </strong>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={!audio || busy}
            onClick={() => void runAutoDetect()}
            data-testid="tempo-autodetect-btn"
          >
            <Sparkles size={12} /> {busy ? '分析频谱中…' : '一键自动识别'}
          </button>
          <button type="button" className="btn btn-sm btn-ghost-border" onClick={toggleClickVerify}>
            {verifying ? <Square size={11} /> : <Play size={11} />}
            {verifying ? '停止核验' : audio ? '原曲 + 节拍器核验' : '纯节拍器试听'}
          </button>
          {audio && (
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, marginLeft: 'auto' }}>
              <span>首拍偏移(ms):</span>
              <input
                type="number"
                step={10}
                value={phaseMs}
                onChange={(e) => setPhaseMs(parseInt(e.target.value, 10) || 0)}
                style={{ width: 64, height: 24 }}
              />
            </label>
          )}
        </div>

        {err && <div style={{ color: 'var(--danger)', fontSize: 12 }}>{err}</div>}

        {result && (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 8 }}>
            <div style={{ padding: 8, borderRadius: 6, background: 'var(--bg-panel)', border: '1px solid var(--border-subtle)' }}>
              <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>候选曲速 BPM</div>
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 4 }}>
                {result.bpmCandidates.map((c) => (
                  <button
                    key={c.bpm}
                    type="button"
                    className={`btn btn-sm ${Math.abs(bpm - c.bpm) < 0.2 ? 'btn-primary' : 'btn-ghost-border'}`}
                    onClick={() => setBpm(c.bpm)}
                  >
                    {c.bpm} ({Math.round(c.confidence * 100)}%)
                  </button>
                ))}
              </div>
            </div>
            <div style={{ padding: 8, borderRadius: 6, background: 'var(--bg-panel)', border: '1px solid var(--border-subtle)' }}>
              <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>候选拍号</div>
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 4 }}>
                {result.meterCandidates.map((m) => (
                  <button
                    key={m.label}
                    type="button"
                    className={`btn btn-sm ${beats === m.beats && beatType === m.beatType ? 'btn-primary' : 'btn-ghost-border'}`}
                    onClick={() => {
                      setBeats(m.beats);
                      setBeatType(m.beatType);
                      setUseVbr(m.beatType === 8 && m.beats % 3 === 0);
                    }}
                  >
                    {m.label} ({Math.round(m.confidence * 100)}%)
                  </button>
                ))}
              </div>
            </div>
            <div style={{ padding: 8, borderRadius: 6, background: 'var(--bg-panel)', border: '1px solid var(--border-subtle)' }}>
              <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>候选调号 (Chromagram)</div>
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 4 }}>
                {result.keyCandidates.slice(0, 3).map((k) => (
                  <button
                    key={k.tympKey}
                    type="button"
                    className={`btn btn-sm ${keyName === k.tympKey ? 'btn-primary' : 'btn-ghost-border'}`}
                    onClick={() => {
                      setKeyName(k.tympKey);
                      setFifths(k.fifths);
                    }}
                  >
                    {k.keyLabel}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Section 2: Manual Tap Tempo & Accent-Meter Tapper */}
      <div
        style={{
          padding: 12,
          borderRadius: 8,
          background: 'var(--bg-panel-alt)',
          border: '1px solid var(--border-subtle)',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
          <strong style={{ fontSize: 12.5, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <Hand size={14} /> 手动敲击测速与测拍 (Tap Tempo)
          </strong>
          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
            快捷键：<kbd>Space</kbd> 敲普通拍 · <kbd>Enter</kbd> 或 <kbd>A</kbd> 敲第一强拍（连续敲强拍可自动算拍号）
          </span>
        </div>

        <div style={{ display: 'flex', gap: 10, alignItems: 'stretch', flexWrap: 'wrap' }}>
          <button
            type="button"
            onClick={() => triggerTap(true)}
            data-testid="tap-accent-btn"
            style={{
              flex: '1 1 160px',
              minHeight: 68,
              borderRadius: 10,
              border: '2px solid var(--mode-aux)',
              background: tapFlash === 'accent' ? 'var(--mode-aux)' : 'var(--mode-aux-soft)',
              color: tapFlash === 'accent' ? '#111' : 'var(--text-primary)',
              fontWeight: 700,
              fontSize: 14,
              cursor: 'pointer',
              transition: 'background 0.08s',
            }}
          >
            重拍 · 第 1 拍 (Enter / A)
          </button>
          <button
            type="button"
            onClick={() => triggerTap(false)}
            data-testid="tap-beat-btn"
            style={{
              flex: '1.5 1 200px',
              minHeight: 68,
              borderRadius: 10,
              border: '2px solid var(--accent)',
              background: tapFlash === 'beat' ? 'var(--accent)' : 'var(--accent-soft)',
              color: tapFlash === 'beat' ? '#fff' : 'var(--text-primary)',
              fontWeight: 700,
              fontSize: 14,
              cursor: 'pointer',
              transition: 'background 0.08s',
            }}
          >
            普通拍 · 轻敲节拍 (Space)
          </button>
          <div
            style={{
              flex: '1 1 170px',
              padding: '8px 12px',
              borderRadius: 10,
              background: 'var(--bg-input)',
              border: '1px solid var(--border-subtle)',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'center',
              gap: 3,
            }}
          >
            <div style={{ fontSize: 22, fontWeight: 800, fontFamily: 'var(--font-mono)', color: 'var(--accent)' }}>
              {tapSnap.bpm ? `${tapSnap.bpm} BPM` : '-- BPM'}
            </div>
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              已敲 {tapSnap.tapCount} 拍 · 稳度 {tapSnap.stabilityPct}%
              {tapSnap.inferredMeterLabel ? ` · 推定 ${tapSnap.inferredMeterLabel}` : ''}
            </div>
            <button
              type="button"
              className="btn btn-sm btn-ghost-border"
              style={{ alignSelf: 'flex-start', marginTop: 2 }}
              onClick={() => {
                trackerRef.current.reset();
                setTapSnap(trackerRef.current.snapshot());
              }}
            >
              <RotateCcw size={11} /> 清零重敲
            </button>
          </div>
        </div>
      </div>

      {/* Section 3: Final Parameter Editor & 1-Click Write to Score */}
      <div
        style={{
          padding: 10,
          borderRadius: 8,
          background: 'var(--bg-panel)',
          border: '1px solid var(--border-strong)',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
          fontSize: 12,
        }}
      >
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <input type="checkbox" checked={applyBpm} onChange={(e) => setApplyBpm(e.target.checked)} />
            <span>曲速:</span>
            <input
              type="number"
              min={20}
              max={360}
              step={0.5}
              value={bpm}
              onChange={(e) => setBpm(Math.max(20, parseFloat(e.target.value) || 120))}
              style={{ width: 68, height: 26 }}
            />
            <button type="button" className="btn btn-sm btn-ghost-border" onClick={() => setBpm(+(bpm / 2).toFixed(1))} title="半速">
              ÷2
            </button>
            <button type="button" className="btn btn-sm btn-ghost-border" onClick={() => setBpm(+(bpm * 2).toFixed(1))} title="倍速">
              ×2
            </button>
          </label>

          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <input type="checkbox" checked={applyMeter} onChange={(e) => setApplyMeter(e.target.checked)} />
            <span>拍号:</span>
            <select
              className="sel-compact"
              style={{ height: 26 }}
              value={`${beats}/${beatType}`}
              onChange={(e) => {
                const [b, bt] = e.target.value.split('/').map(Number);
                setBeats(b);
                setBeatType(bt);
                setUseVbr(bt === 8 && b % 3 === 0);
              }}
            >
              {['4/4', '3/4', '6/8', '2/4', '5/4', '7/8', '9/8', '12/8', '2/2'].map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
          </label>

          {beatType === 8 && beats % 3 === 0 && (
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11 }}>
              <input type="checkbox" checked={useVbr} onChange={(e) => setUseVbr(e.target.checked)} />
              使用 <code>|vbr</code> (附点四分音符)
            </label>
          )}

          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <input type="checkbox" checked={applyKey} onChange={(e) => setApplyKey(e.target.checked)} />
            <span>调号:</span>
            <select
              className="sel-compact"
              style={{ height: 26 }}
              value={`${keyName}|${fifths}`}
              onChange={(e) => {
                const [k, f] = e.target.value.split('|');
                setKeyName(k);
                setFifths(parseInt(f, 10) || 0);
              }}
            >
              {KEY_PRESET_LIST.map((kp) => (
                <option key={kp.tympKey} value={`${kp.tympKey}|${kp.fifths}`}>
                  {kp.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            onClick={() => applyToScore('score-start')}
            data-testid="tempo-apply-start-btn"
          >
            <Check size={12} /> 写入曲首设定
          </button>
          <button type="button" className="btn btn-sm btn-ghost-border" onClick={() => applyToScore('caret')}>
            在光标处插入变拍/变速 (L{caret.line}:C{caret.col})
          </button>
          <button
            type="button"
            className="btn btn-sm btn-ghost-border"
            style={{ marginLeft: 'auto' }}
            onClick={() => {
              onSyncToTranscribe({ bpm, beats, beatType, keyName, fifths });
              showToast(`已将 ${bpm} BPM · ${beats}/${beatType} · 1=${keyName} 同步到「音频转音符组」`, 'success');
            }}
          >
            同步到转谱页 →
          </button>
        </div>
      </div>
    </div>
  );
};
