import React, { useEffect, useRef, useState } from 'react';
import { Keyboard, Music2, Plug, X } from 'lucide-react';
import { audioEngine } from '../audio/AudioEngine';
import {
  buildMidiStepInputTransaction,
  webMidiController,
  type MidiDeviceInfo,
} from '../editor/midiInput';
import { useStudioStore } from '../store/studioStore';

const OCTAVE_KEYS: Array<{ semi: number; label: string; black: boolean }> = [
  { semi: 0, label: 'C', black: false },
  { semi: 1, label: 'C#', black: true },
  { semi: 2, label: 'D', black: false },
  { semi: 3, label: 'D#', black: true },
  { semi: 4, label: 'E', black: false },
  { semi: 5, label: 'F', black: false },
  { semi: 6, label: 'F#', black: true },
  { semi: 7, label: 'G', black: false },
  { semi: 8, label: 'G#', black: true },
  { semi: 9, label: 'A', black: false },
  { semi: 10, label: 'A#', black: true },
  { semi: 11, label: 'B', black: false },
];

export const VirtualPianoBar: React.FC = () => {
  const show = useStudioStore((s) => s.showVirtualPiano);
  const toggleVirtualPiano = useStudioStore((s) => s.toggleVirtualPiano);
  const showToast = useStudioStore((s) => s.showToast);

  const [baseOctave, setBaseOctave] = useState(4);
  const [stepCols, setStepCols] = useState(4); // 4 = quarter, 2 = eighth, 1 = sixteenth, 8 = half
  const [devices, setDevices] = useState<MidiDeviceInfo[]>([]);
  const [midiConnected, setMidiConnected] = useState(false);
  const [activeMidi, setActiveMidi] = useState<number | null>(null);
  const activeTimerRef = useRef<number | null>(null);

  const commitMidiCluster = (notes: number[], vel = 92) => {
    const st = useStudioStore.getState();
    const curVoice = st.ast?.voices?.find((v) => v.line === st.caret.line);
    // AST `program` is 1-based GM (1..128); AudioEngine expects 0-based (0..127)
    const gmProgram = Math.max(0, (curVoice?.program ?? 1) - 1);
    for (const m of notes) {
      audioEngine.auditionNote(m, gmProgram, 0.34, vel, curVoice?.kind === 2);
    }
    const tx = buildMidiStepInputTransaction(st.content, st.ast, st.caret, notes, stepCols);
    if (tx) {
      void st.commitTransaction(tx);
    }
  };

  useEffect(() => {
    if (!show) {
      if (activeTimerRef.current !== null) {
        window.clearTimeout(activeTimerRef.current);
        activeTimerRef.current = null;
      }
      setActiveMidi(null);
      setMidiConnected(false);
      webMidiController.disconnect();
      return;
    }
    setDevices(webMidiController.listDevices());
    const unsubDevs = webMidiController.onDevicesChange(setDevices);
    const unsubNotes = webMidiController.onNoteCluster((notes, vel) => {
      setActiveMidi(notes[notes.length - 1] ?? null);
      commitMidiCluster(notes, vel);
      if (activeTimerRef.current !== null) window.clearTimeout(activeTimerRef.current);
      activeTimerRef.current = window.setTimeout(() => {
        activeTimerRef.current = null;
        setActiveMidi(null);
      }, 160);
    });
    return () => {
      unsubDevs();
      unsubNotes();
      if (activeTimerRef.current !== null) {
        window.clearTimeout(activeTimerRef.current);
        activeTimerRef.current = null;
      }
    };
  }, [show, stepCols]);

  // Disconnect MIDI hardware inputs when component unmounts
  useEffect(() => {
    return () => {
      webMidiController.disconnect();
    };
  }, []);

  if (!show) return null;

  const connectMidi = async () => {
    if (!webMidiController.isSupported()) {
      showToast('当前浏览器不支持 WebMIDI，可直接点按下方虚拟琴键步进录入', 'warn');
      return;
    }
    try {
      const devs = await webMidiController.connect();
      setDevices(devs);
      setMidiConnected(true);
      showToast(
        devs.length > 0 ? `已连接 ${devs.length} 台 MIDI 键盘：${devs[0].name}` : 'WebMIDI 已就绪（暂未检测到外接键盘）',
        devs.length > 0 ? 'success' : 'info'
      );
    } catch (ex) {
      showToast(`WebMIDI 连接失败: ${ex instanceof Error ? ex.message : String(ex)}`, 'danger');
    }
  };

  const keys: Array<{ midi: number; label: string; black: boolean }> = [];
  for (let oct = baseOctave; oct <= baseOctave + 1; oct++) {
    for (const k of OCTAVE_KEYS) {
      keys.push({ midi: (oct + 1) * 12 + k.semi, label: `${k.label}${oct}`, black: k.black });
    }
  }
  const whiteKeys = keys.filter((k) => !k.black);

  return (
    <div
      style={{
        borderTop: '1px solid var(--border-subtle)',
        background: 'var(--bg-panel)',
        padding: '6px 10px 8px',
        userSelect: 'none',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6, flexWrap: 'wrap', fontSize: 12 }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontWeight: 600 }}>
          <Keyboard size={13} /> 琴键 / WebMIDI 步进录入
        </span>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          步长:
          <select
            className="sel-compact"
            value={stepCols}
            onChange={(e) => setStepCols(Number(e.target.value))}
          >
            <option value={1}>十六分 (1列)</option>
            <option value={2}>八分 (2列)</option>
            <option value={4}>四分 (4列)</option>
            <option value={8}>二分 (8列)</option>
          </select>
        </label>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <button className="btn btn-sm" onClick={() => setBaseOctave((o) => Math.max(1, o - 1))}>Oct -</button>
          <span style={{ fontFamily: 'var(--font-mono)', minWidth: 52, textAlign: 'center' }}>
            C{baseOctave}–B{baseOctave + 1}
          </span>
          <button className="btn btn-sm" onClick={() => setBaseOctave((o) => Math.min(6, o + 1))}>Oct +</button>
        </div>
        <button
          className={`btn btn-sm ${midiConnected ? 'btn-active' : 'btn-ghost-border'}`}
          onClick={() => void connectMidi()}
        >
          <Plug size={12} /> {devices.length > 0 ? `MIDI: ${devices[0].name}` : midiConnected ? 'MIDI 已监听' : '连接外接 MIDI 键盘'}
        </button>
        <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>
          <Music2 size={11} style={{ verticalAlign: -2 }} /> 多键同按 60ms 内自动录入和弦
        </span>
        <button className="btn btn-icon btn-sm" style={{ marginLeft: 'auto' }} onClick={toggleVirtualPiano} title="收起琴键">
          <X size={13} />
        </button>
      </div>

      <div style={{ position: 'relative', height: 64, display: 'flex', gap: 2, overflowX: 'auto' }}>
        {whiteKeys.map((wk) => {
          const sharpMidi = wk.midi + 1;
          const hasSharp = keys.some((k) => k.midi === sharpMidi && k.black);
          const isActive = activeMidi === wk.midi;
          return (
            <div key={wk.midi} style={{ position: 'relative', flex: '1 0 28px', minWidth: 28, height: '100%' }}>
              <button
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault();
                  setActiveMidi(wk.midi);
                  commitMidiCluster([wk.midi]);
                }}
                onMouseUp={() => setActiveMidi(null)}
                onMouseLeave={() => setActiveMidi(null)}
                style={{
                  width: '100%',
                  height: '100%',
                  borderRadius: '0 0 5px 5px',
                  border: '1px solid var(--border-subtle)',
                  background: isActive ? 'var(--accent)' : '#f8fafc',
                  color: isActive ? '#fff' : '#334155',
                  fontSize: 9.5,
                  display: 'flex',
                  alignItems: 'flex-end',
                  justifyContent: 'center',
                  paddingBottom: 3,
                  cursor: 'pointer',
                }}
              >
                {wk.label}
              </button>
              {hasSharp && (
                <button
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setActiveMidi(sharpMidi);
                    commitMidiCluster([sharpMidi]);
                  }}
                  onMouseUp={() => setActiveMidi(null)}
                  onMouseLeave={() => setActiveMidi(null)}
                  style={{
                    position: 'absolute',
                    top: 0,
                    right: -9,
                    width: 18,
                    height: '60%',
                    zIndex: 2,
                    borderRadius: '0 0 4px 4px',
                    border: '1px solid #0f172a',
                    background: activeMidi === sharpMidi ? 'var(--accent)' : '#1e293b',
                    color: '#e2e8f0',
                    fontSize: 8,
                    cursor: 'pointer',
                  }}
                  title={`MIDI ${sharpMidi}`}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
