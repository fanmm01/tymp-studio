import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  FileAudio,
  Music,
  Play,
  Radio,
  Square,
  Upload,
  Wand2,
  Waves,
  X,
} from 'lucide-react';
import { useStudioStore } from '../../store/studioStore';
import { audioToolsWorker } from '../../workers/audioToolsClient';
import {
  decodeAudioFileToStereo,
  formatTimeMMSS,
  keyMetaFromFifths,
  type ArrangingToolTab,
  type LoadedAudioAsset,
} from './arranging/sharedAudio';
import { StemsTab } from './arranging/StemsTab';
import { TranscribeTab } from './arranging/TranscribeTab';
import { TempoMeterTab } from './arranging/TempoMeterTab';
import { UtilitiesTab } from './arranging/UtilitiesTab';

export interface ArrangingToolsModalProps {
  initialTab?: ArrangingToolTab;
  onClose: () => void;
}

export const ArrangingToolsModal: React.FC<ArrangingToolsModalProps> = ({
  initialTab = 'stems',
  onClose,
}) => {
  const ast = useStudioStore((s) => s.ast);
  const showToast = useStudioStore((s) => s.showToast);

  const [tab, setTab] = useState<ArrangingToolTab>(initialTab);
  const [audio, setAudio] = useState<LoadedAudioAsset | null>(null);
  const [decoding, setDecoding] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  // Shared parameters synced between Tempo Detector and Transcriber (initialized from active score key!)
  const initialScoreSeg = useMemo(() => ast?.timeSegs?.[0], [ast]);
  const initialKeyMeta = useMemo(
    () => keyMetaFromFifths(initialScoreSeg?.fifths ?? 0, Boolean(initialScoreSeg?.isMinor)),
    [initialScoreSeg]
  );
  const [transcribeMode, setTranscribeMode] = useState<'vocal' | 'piano'>('vocal');
  const [syncedBpm, setSyncedBpm] = useState(initialScoreSeg?.tempo || 120);
  const [syncedBeats, setSyncedBeats] = useState(initialScoreSeg?.beats || 4);
  const [syncedBeatType, setSyncedBeatType] = useState(initialScoreSeg?.beatType || 4);
  const [syncedKey, setSyncedKey] = useState(initialKeyMeta.tympKey);
  const [syncedFifths, setSyncedFifths] = useState(initialKeyMeta.fifths);

  // Quick preview playback for loaded source audio
  const [srcPlaying, setSrcPlaying] = useState(false);
  const srcCtxRef = useRef<AudioContext | null>(null);
  const srcTimerRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const modalCardRef = useRef<HTMLDivElement>(null);
  const decodeSeqRef = useRef(0);

  const stopSrcPlay = () => {
    if (srcTimerRef.current !== null) {
      window.clearTimeout(srcTimerRef.current);
      srcTimerRef.current = null;
    }
    if (srcCtxRef.current) {
      try {
        void srcCtxRef.current.close();
      } catch {
        /* ignore */
      }
      srcCtxRef.current = null;
    }
    setSrcPlaying(false);
  };

  useEffect(() => {
    // Move focus off underlying editor IME input into modal card so Space/A/typing never mutates the score!
    const active = document.activeElement as HTMLElement | null;
    if (active && active !== document.body && typeof active.blur === 'function') {
      active.blur();
    }
    modalCardRef.current?.focus();
    return () => {
      stopSrcPlay();
      audioToolsWorker.cancelAll();
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const loadAudioFile = async (file: File) => {
    const seq = ++decodeSeqRef.current;
    stopSrcPlay();
    setDecoding(true);
    try {
      const decoded = await decodeAudioFileToStereo(file);
      if (seq !== decodeSeqRef.current) return;
      setAudio(decoded);
      showToast(`已加载音频 ${file.name} (${formatTimeMMSS(decoded.durationSec)} · ${decoded.sampleRate} Hz)`, 'success');
    } catch (e) {
      if (seq === decodeSeqRef.current) {
        showToast(`无法解码音频文件：${e instanceof Error ? e.message : String(e)}`, 'danger');
      }
    } finally {
      if (seq === decodeSeqRef.current) setDecoding(false);
    }
  };

  const toggleSrcPlay = () => {
    if (srcPlaying) {
      stopSrcPlay();
      return;
    }
    if (!audio || audio.left.length === 0) return;
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    srcCtxRef.current = ctx;
    const buf = ctx.createBuffer(2, audio.left.length, audio.sampleRate);
    buf.copyToChannel(new Float32Array(audio.left), 0);
    buf.copyToChannel(new Float32Array(audio.right), 1);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    src.start();
    setSrcPlaying(true);
    srcTimerRef.current = window.setTimeout(() => stopSrcPlay(), Math.ceil((audio.durationSec + 0.1) * 1000));
  };

  return (
    <div
      className="modal-backdrop"
      onMouseDown={onClose}
      data-testid="arranging-tools-modal"
    >
      <div
        ref={modalCardRef}
        tabIndex={-1}
        className="modal-card"
        style={{ width: 'min(980px, 96vw)', maxHeight: 'min(90dvh, 880px)', outline: 'none' }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontWeight: 700 }}>
            <Wand2 size={16} /> 编曲小工具箱 · Audio & Arranging Toolkit
          </span>
          <button type="button" className="btn btn-icon btn-sm" onClick={onClose} title="关闭 (Esc)">
            <X size={15} />
          </button>
        </div>

        {/* 4-Tab Bar */}
        <div className="tab-strip" style={{ padding: '0 12px', gap: 4, overflowX: 'auto' }}>
          <button
            type="button"
            className={`tab-btn ${tab === 'stems' ? 'active' : ''}`}
            style={{ flex: 'none', padding: '0 12px' }}
            onClick={() => setTab('stems')}
            data-testid="arranging-tab-stems"
          >
            <Waves size={12} /> 提取主唱 / 和声 / 分轨
          </button>
          <button
            type="button"
            className={`tab-btn ${tab === 'transcribe' ? 'active' : ''}`}
            style={{ flex: 'none', padding: '0 12px' }}
            onClick={() => setTab('transcribe')}
            data-testid="arranging-tab-transcribe"
          >
            <Music size={12} /> 人声 / 钢琴转音符组
          </button>
          <button
            type="button"
            className={`tab-btn ${tab === 'tempo' ? 'active' : ''}`}
            style={{ flex: 'none', padding: '0 12px' }}
            onClick={() => setTab('tempo')}
            data-testid="arranging-tab-tempo"
          >
            <Activity size={12} /> 拍号 / 曲速识别 & 手动敲击
          </button>
          <button
            type="button"
            className={`tab-btn ${tab === 'utilities' ? 'active' : ''}`}
            style={{ flex: 'none', padding: '0 12px' }}
            onClick={() => setTab('utilities')}
            data-testid="arranging-tab-utilities"
          >
            <Radio size={12} /> 实时调音器 & 编曲工具
          </button>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12, overflowY: 'auto' }}>
          {/* Shared Audio Dropzone / Loaded Waveform Strip (shown on audio-driven tabs) */}
          {tab !== 'utilities' && (
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                const f = e.dataTransfer.files?.[0];
                if (f) void loadAudioFile(f);
              }}
              style={{
                padding: '9px 12px',
                borderRadius: 8,
                border: `1.5px dashed ${dragOver ? 'var(--accent)' : 'var(--border-strong)'}`,
                background: dragOver ? 'var(--accent-soft)' : 'var(--bg-input)',
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                flexWrap: 'wrap',
              }}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept="audio/*,.mp3,.wav,.flac,.ogg,.m4a,.aac"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (f) void loadAudioFile(f);
                }}
              />
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={decoding}
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload size={12} /> {decoding ? '解码中…' : audio ? '更换音频' : '选择 / 拖入音频文件'}
              </button>

              {audio ? (
                <>
                  <button type="button" className="btn btn-sm btn-ghost-border" onClick={toggleSrcPlay}>
                    {srcPlaying ? <Square size={11} /> : <Play size={11} />} {srcPlaying ? '停止' : '试听原曲'}
                  </button>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                    <FileAudio size={14} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                    <span style={{ fontSize: 12, fontWeight: 600, maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {audio.name}
                    </span>
                    <span style={{ fontSize: 11, fontFamily: 'var(--font-mono)', color: 'var(--text-muted)' }}>
                      {formatTimeMMSS(audio.durationSec)} · {(audio.sampleRate / 1000).toFixed(1)}kHz
                    </span>
                  </div>
                  {/* Compact inline waveform sparkline */}
                  <div
                    style={{
                      flex: 1,
                      minWidth: 120,
                      height: 26,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 1.5,
                      overflow: 'hidden',
                    }}
                    aria-hidden="true"
                  >
                    {audio.peaks.slice(0, 80).map((pk, idx) => (
                      <div
                        key={idx}
                        style={{
                          flex: 1,
                          height: `${Math.round(pk * 100)}%`,
                          background: 'var(--accent)',
                          opacity: 0.65,
                          borderRadius: 1,
                        }}
                      />
                    ))}
                  </div>
                </>
              ) : (
                <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                  支持 <code>.mp3 / .wav / .flac / .ogg / .m4a</code>，加载一次即可在「分轨 → 识别拍速 → 转音符组」间无缝共用。
                </span>
              )}
            </div>
          )}

          {/* Active Tab Content */}
          {tab === 'stems' && (
            <StemsTab
              audio={audio}
              onSendToTranscribe={(stemAsset, suggestedMode) => {
                stopSrcPlay();
                setAudio(stemAsset);
                setTranscribeMode(suggestedMode);
                setTab('transcribe');
                showToast(`已将「${stemAsset.name}」送入音符提取工作台`, 'info');
              }}
            />
          )}
          {tab === 'transcribe' && (
            <TranscribeTab
              audio={audio}
              initialSourceMode={transcribeMode}
              syncedBpm={syncedBpm}
              syncedBeats={syncedBeats}
              syncedBeatType={syncedBeatType}
              syncedKey={syncedKey}
              syncedFifths={syncedFifths}
              onInserted={onClose}
            />
          )}
          {tab === 'tempo' && (
            <TempoMeterTab
              audio={audio}
              active={tab === 'tempo'}
              onSyncToTranscribe={(p) => {
                setSyncedBpm(p.bpm);
                setSyncedBeats(p.beats);
                setSyncedBeatType(p.beatType);
                setSyncedKey(p.keyName);
                setSyncedFifths(p.fifths);
                setTab('transcribe');
              }}
            />
          )}
          {tab === 'utilities' && <UtilitiesTab />}
        </div>
      </div>
    </div>
  );
};

export default ArrangingToolsModal;
