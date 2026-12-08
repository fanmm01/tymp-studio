import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Lock,
  Mic2,
  RefreshCw,
  Search,
  ShieldAlert,
  X,
} from 'lucide-react';
import { api } from '../api/client';
import type { Sv2Instance, Sv2PushPlan } from '../api/types';
import { useStudioStore } from '../store/studioStore';

const ModalShell: React.FC<{
  title: React.ReactNode;
  onClose: () => void;
  width?: number;
  footer?: React.ReactNode;
  children: React.ReactNode;
}> = ({ title, onClose, width = 620, footer, children }) => (
  <div className="modal-backdrop" onMouseDown={onClose}>
    <div className="modal-card" style={{ width: `min(${width}px, 96vw)` }} onMouseDown={(e) => e.stopPropagation()}>
      <div className="modal-header">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>{title}</span>
        <button className="btn btn-icon btn-sm" onClick={onClose}>
          <X size={15} />
        </button>
      </div>
      <div className="modal-body">{children}</div>
      {footer && <div className="modal-footer">{footer}</div>}
    </div>
  </div>
);

/* ── 1. Login Screen (Web Auth) ─────────────────────────────────────────── */
export const LoginScreen: React.FC = () => {
  const [secret, setSecret] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const boot = useStudioStore((s) => s.boot);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!secret.trim()) return;
    setBusy(true);
    setErr('');
    try {
      await api.login(secret);
      await boot();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : '认证失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ width: '100%', height: '100%', display: 'grid', placeItems: 'center', background: 'var(--bg-frame)' }}>
      <form
        onSubmit={submit}
        className="modal-card"
        style={{ width: 380, padding: 26, display: 'flex', flexDirection: 'column', gap: 14 }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span className="brand-dot" style={{ width: 34, height: 34, fontSize: 18 }}>T</span>
          <div>
            <div style={{ fontWeight: 800, fontSize: 16 }}>Tymp Studio</div>
            <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>远程乐谱工作站 · 安全登录</div>
          </div>
        </div>
        <div className="field">
          <label>访问密码 / Bearer Token</label>
          <input
            type="password"
            autoFocus
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            placeholder="输入服务端 --password 或令牌"
          />
        </div>
        {err && <div style={{ color: 'var(--danger)', fontSize: 12 }}>{err}</div>}
        <button type="submit" className="btn btn-primary" style={{ height: 34 }} disabled={busy}>
          <Lock size={14} /> {busy ? '验证中…' : '解锁工作站'}
        </button>
      </form>
    </div>
  );
};

/* ── 2. New Score Wizard ────────────────────────────────────────────────── */
const NewScoreModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const instruments = useStudioStore((s) => s.instruments);
  const refreshFiles = useStudioStore((s) => s.refreshFiles);
  const openFile = useStudioStore((s) => s.openFile);
  const showToast = useStudioStore((s) => s.showToast);

  const [fileName, setFileName] = useState('new_song.tymp');
  const [title, setTitle] = useState('新作品');
  const [author, setAuthor] = useState('Composer');
  const [key, setKey] = useState('C');
  const [beats, setBeats] = useState(4);
  const [beatType, setBeatType] = useState(4);
  const [tempo, setTempo] = useState(112);
  const [measures, setMeasures] = useState(16);
  const [melodyOct, setMelodyOct] = useState(4);
  const [harmonies, setHarmonies] = useState(1);
  const [selectedIds, setSelectedIds] = useState<string[]>(['PNO', 'AGTR']);
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState(false);

  const protos = instruments?.prototypes ?? [];
  const filtered = protos.filter((p) => {
    if (!filter) return true;
    return `${p.id} ${p.name} ${p.chinese}`.toLowerCase().includes(filter.toLowerCase());
  });

  const create = async () => {
    setBusy(true);
    try {
      const target = fileName.endsWith('.tymp') || fileName.endsWith('.txt') ? fileName : fileName + '.tymp';
      const chosen = selectedIds
        .map((id) => protos.find((p) => p.id === id))
        .filter((p): p is NonNullable<typeof p> => Boolean(p))
        .map((p) => ({
          id: p.id,
          name: p.name,
          program: p.program,
          octave: p.clef === 'F' ? 3 : 4,
        }));
      await api.createScore(target, {
        title,
        author,
        key,
        beats,
        beatType,
        tempo,
        accu: 4,
        measures,
        harmonies,
        melodyOct,
        instruments: chosen.length ? chosen : [{ id: 'PNO', name: 'Acoustic Grand Piano', program: 1, octave: 4 }],
      });
      await refreshFiles();
      await openFile(target);
      showToast(`已创建 ${target}`, 'success');
      onClose();
    } catch (e) {
      showToast(`创建失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalShell
      title="新建 .tymp 乐谱向导"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn btn-primary" onClick={() => void create()} disabled={busy}>
            {busy ? '生成中…' : '创建并打开'}
          </button>
        </>
      }
    >
      <div className="grid-3">
        <div className="field">
          <label>文件名</label>
          <input value={fileName} onChange={(e) => setFileName(e.target.value)} />
        </div>
        <div className="field">
          <label>曲名 Title</label>
          <input value={title} onChange={(e) => setTitle(e.target.value)} />
        </div>
        <div className="field">
          <label>作者 Author</label>
          <input value={author} onChange={(e) => setAuthor(e.target.value)} />
        </div>
      </div>
      <div className="grid-3">
        <div className="field">
          <label>调号 Key</label>
          <select value={key} onChange={(e) => setKey(e.target.value)}>
            {['C', 'G', 'D', 'A', 'E', 'F', 'bB', 'bE', 'bA', 'Am', 'Em', 'Bm', '#Fm', 'Dm', 'Gm', 'Cm'].map((k) => (
              <option key={k} value={k}>{k}</option>
            ))}
          </select>
        </div>
        <div className="field">
          <label>拍号 Meter</label>
          <div style={{ display: 'flex', gap: 4 }}>
            <input type="number" min={1} max={12} value={beats} onChange={(e) => setBeats(+e.target.value || 4)} style={{ width: '50%' }} />
            <select value={beatType} onChange={(e) => setBeatType(+e.target.value)} style={{ width: '50%' }}>
              {[2, 4, 8, 16].map((b) => <option key={b} value={b}>{b}</option>)}
            </select>
          </div>
        </div>
        <div className="field">
          <label>速度 BPM</label>
          <input type="number" min={30} max={280} value={tempo} onChange={(e) => setTempo(+e.target.value || 120)} />
        </div>
      </div>
      <div className="grid-3">
        <div className="field">
          <label>初始小节数</label>
          <input type="number" min={4} max={128} value={measures} onChange={(e) => setMeasures(+e.target.value || 16)} />
        </div>
        <div className="field">
          <label>主唱基准八度 (&gt;N)</label>
          <select value={melodyOct} onChange={(e) => setMelodyOct(+e.target.value)}>
            {[3, 4, 5].map((o) => <option key={o} value={o}>O{o}</option>)}
          </select>
        </div>
        <div className="field">
          <label>和声轨数量</label>
          <input type="number" min={0} max={6} value={harmonies} onChange={(e) => setHarmonies(+e.target.value || 0)} />
        </div>
      </div>
      <div className="field">
        <label>伴奏乐器（来自 instruments.h · 已选 {selectedIds.length}）</label>
        <input placeholder="搜索乐器 ID / 英文 / 中文…" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <div style={{ maxHeight: 150, overflowY: 'auto', display: 'flex', flexWrap: 'wrap', gap: 4, padding: 6, background: 'var(--bg-input)', borderRadius: 6, border: '1px solid var(--border-subtle)' }}>
          {filtered.slice(0, 60).map((p) => {
            const on = selectedIds.includes(p.id);
            return (
              <button
                key={p.id}
                type="button"
                className={`btn btn-sm ${on ? 'btn-primary' : 'btn-ghost-border'}`}
                onClick={() =>
                  setSelectedIds((prev) => (on ? prev.filter((x) => x !== p.id) : [...prev, p.id]))
                }
              >
                {p.id} · {p.chinese}
              </button>
            );
          })}
        </div>
      </div>
    </ModalShell>
  );
};

/* ── 3. Export Modal (All 11 Formats incl. Pure C99 SV2 .svp!) ──────────── */
const FORMATS: { id: string; ext: string; label: string; desc: string; needMs4?: boolean; tag?: string }[] = [
  { id: 'svp', ext: '.svp', label: 'Synthesizer V 2 (.svp)', desc: '纯 ISO C99 核心生成 version:196 工程（精确 blicks + 可选 9 维表现力）', tag: 'C99' },
  { id: 'musicxml', ext: '.musicxml', label: 'MusicXML 4.0', desc: '原生 C 核心 tymp2musicxml.exe 无损输出' },
  { id: 'mid', ext: '.mid', label: '标准 MIDI (.mid)', desc: 'MuseScore 4 导出（缺省自动切换内置 SMF Type 1）' },
  { id: 'mscz', ext: '.mscz', label: 'MuseScore 4 (.mscz)', desc: '支持自动分谱 <Dynamic> 镜像', needMs4: true },
  { id: 'pdf', ext: '.pdf', label: '五线谱 PDF (.pdf)', desc: 'MuseScore 4 出版级排版', needMs4: true },
  { id: 'jianpu-pdf', ext: '.jianpu.pdf', label: '简谱 PDF (.pdf)', desc: '内置矢量简谱引擎 A4 分页 PDF' },
  { id: 'jianpu-svg', ext: '.jianpu.html', label: '简谱矢量 SVG/HTML', desc: '零依赖可打印矢量简谱网页' },
  { id: 'wav', ext: '.wav', label: 'WAV 音频 (.wav)', desc: 'MuseScore 4 离线渲染', needMs4: true },
  { id: 'mp3', ext: '.mp3', label: 'MP3 音频 (.mp3)', desc: 'MuseScore 4 离线渲染', needMs4: true },
  { id: 'tymp', ext: '.tymp', label: '标准文字谱 (.tymp)', desc: '无损文本规范原样输出' },
  { id: 'expanded', ext: '.expanded.tymp', label: '展开标记谱 (.expanded.tymp)', desc: '将全部标记/&r/@lN 展开为纯数字' },
];

const ExportModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const filePath = useStudioStore((s) => s.filePath);
  const content = useStudioStore((s) => s.content);
  const ast = useStudioStore((s) => s.ast);
  const system = useStudioStore((s) => s.system);
  const refreshFiles = useStudioStore((s) => s.refreshFiles);
  const showToast = useStudioStore((s) => s.showToast);

  const [format, setFormat] = useState('svp');
  const [noLyrics, setNoLyrics] = useState(false);
  const [mirrorDynamics, setMirrorDynamics] = useState(true);
  // Pure C99 tymp2svp options
  const [vocalsOnly, setVocalsOnly] = useState(true);
  const [selectedTracks, setSelectedTracks] = useState<number[]>([]);
  const [autoExpr, setAutoExpr] = useState(true);
  const [language, setLanguage] = useState('mandarin');
  const [orphanLyric, setOrphanLyric] = useState('啊');
  const [chordPickBottom, setChordPickBottom] = useState(false);
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState('');

  const curFmt = FORMATS.find((f) => f.id === format) ?? FORMATS[0];
  const baseName = (filePath.split('/').pop() || 'score').replace(/\.[^.]+$/, '');

  const buildReq = () => ({
    format,
    noLyrics,
    mirrorDynamics,
    svpOpts: {
      workIdx: 0,
      vocalsOnly,
      tracks: selectedTracks.length ? selectedTracks : undefined,
      autoExpr,
      language,
      orphanLyric,
      chordPickBottom,
    },
    jianpuOpts: { workIdx: 0, measuresPerRow: 4, showChords: true, showLyrics: true },
  });

  const run = async (download: boolean) => {
    setBusy(true);
    setLog('');
    try {
      if (download) {
        await api.exportDownload(filePath, content, buildReq(), baseName + curFmt.ext);
        showToast(`已下载 ${baseName + curFmt.ext}`, 'success');
      } else {
        const res = await api.exportToWorkspace(filePath, content, buildReq());
        setLog(res.log || `已写入 ${res.outPath}`);
        await refreshFiles();
        showToast(`已导出至工作区: ${res.outPath}`, 'success');
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setLog('错误: ' + msg);
      showToast(`导出失败: ${msg}`, 'danger');
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalShell
      title={<><Download size={15} /> 多格式导出中心</>}
      width={680}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>关闭</button>
          <button className="btn btn-ghost-border" onClick={() => void run(false)} disabled={busy}>
            保存到服务端工作区
          </button>
          <button className="btn btn-primary" onClick={() => void run(true)} disabled={busy}>
            <Download size={13} /> {busy ? '导出中…' : `下载 ${curFmt.ext}`}
          </button>
        </>
      }
    >
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
        {FORMATS.map((f) => {
          const disabled = Boolean(f.needMs4 && !system?.capabilities.hasMuseScore4);
          return (
            <div
              key={f.id}
              onClick={() => !disabled && setFormat(f.id)}
              style={{
                padding: '7px 10px',
                borderRadius: 7,
                cursor: disabled ? 'not-allowed' : 'pointer',
                opacity: disabled ? 0.42 : 1,
                border: `1.5px solid ${format === f.id ? 'var(--accent)' : 'var(--border-subtle)'}`,
                background: format === f.id ? 'var(--accent-soft)' : 'var(--bg-panel-alt)',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontWeight: 600, fontSize: 12 }}>
                <span>{f.label}</span>
                {f.tag && <span className="badge badge-success">{f.tag}</span>}
              </div>
              <div style={{ fontSize: 10.5, color: 'var(--text-secondary)', marginTop: 2 }}>{f.desc}</div>
            </div>
          );
        })}
      </div>

      {format === 'svp' && (
        <div style={{ padding: 10, borderRadius: 8, background: 'var(--bg-panel-alt)', border: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ fontWeight: 700, fontSize: 12, display: 'flex', justifyContent: 'space-between' }}>
            <span>Synthesizer V 2 参数 (core/tymp2svp.exe · 纯 C99)</span>
            <span className="badge badge-info">version: 196</span>
          </div>
          <div className="grid-3">
            <div className="field">
              <label>语种 (--lang)</label>
              <select value={language} onChange={(e) => setLanguage(e.target.value)}>
                <option value="mandarin">普通话 (mandarin)</option>
                <option value="cantonese">粤语 (cantonese)</option>
                <option value="english">英语 (english)</option>
                <option value="japanese">日语 (japanese)</option>
              </select>
            </div>
            <div className="field">
              <label>休止后孤立 &quot;-&quot; 替换</label>
              <input value={orphanLyric} onChange={(e) => setOrphanLyric(e.target.value)} />
            </div>
            <div className="field">
              <label>和弦拆单音策略</label>
              <select value={chordPickBottom ? 'bottom' : 'top'} onChange={(e) => setChordPickBottom(e.target.value === 'bottom')}>
                <option value="top">取最高音 (top)</option>
                <option value="bottom">取最低音 (bottom)</option>
              </select>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: 12 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <input type="checkbox" checked={vocalsOnly} onChange={(e) => { setVocalsOnly(e.target.checked); setSelectedTracks([]); }} />
              仅导出人声轨（主唱 + 和声）
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <input type="checkbox" checked={autoExpr} onChange={(e) => setAutoExpr(e.target.checked)} />
              自动生成 9 维表现力曲线 (--auto-expr · breathiness ≥ 0)
            </label>
          </div>
          {!vocalsOnly && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
              {(ast?.voices ?? []).map((v) => {
                const on = selectedTracks.includes(v.index);
                return (
                  <button
                    key={v.index}
                    type="button"
                    className={`btn btn-sm ${on ? 'btn-primary' : 'btn-ghost-border'}`}
                    onClick={() =>
                      setSelectedTracks((prev) => (on ? prev.filter((x) => x !== v.index) : [...prev, v.index]))
                    }
                  >
                    #{v.index} {v.isMelody ? '主唱' : v.nameZh || v.id}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {(format === 'mscz' || format === 'wav' || format === 'mp3') && (
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
          <input type="checkbox" checked={mirrorDynamics} onChange={(e) => setMirrorDynamics(e.target.checked)} />
          自动将力度 <code>&lt;Dynamic&gt;</code> 镜像至每个乐器谱表（MuseScore 4 混音防漏）
        </label>
      )}
      {format !== 'svp' && format !== 'tymp' && (
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
          <input type="checkbox" checked={noLyrics} onChange={(e) => setNoLyrics(e.target.checked)} />
          跳过歌词 (-nolyrics)
        </label>
      )}
      {log && (
        <pre style={{ margin: 0, padding: 8, borderRadius: 6, background: 'var(--bg-input)', fontSize: 11, fontFamily: 'var(--font-mono)', whiteSpace: 'pre-wrap' }}>
          {log}
        </pre>
      )}
    </ModalShell>
  );
};

/* ── 4. SV2 Realtime Bridge Push Modal (Mandatory Confirmation Step!) ───── */
const Sv2PushModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const content = useStudioStore((s) => s.content);
  const showToast = useStudioStore((s) => s.showToast);

  const [instances, setInstances] = useState<Sv2Instance[]>([]);
  const [bridgeDir, setBridgeDir] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [fileGuardKey, setFileGuardKey] = useState('');
  const [plan, setPlan] = useState<Sv2PushPlan | null>(null);
  const [result, setResult] = useState<{
    tracksUpdated: number;
    notesWritten: number;
    polyphoneHints: { track: string; index: number; lyric: string; hint: string }[];
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const scan = async () => {
    setErr('');
    try {
      const res = await api.sv2Instances();
      setInstances(res.instances ?? []);
      setBridgeDir(res.bridgeDir);
      const first = (res.instances ?? []).find((x) => x.online);
      if (first && !selectedId) {
        setSelectedId(first.instanceId);
        setFileGuardKey(first.projectFile.split(/[/\\]/).pop() || '');
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  useEffect(() => {
    void scan();
  }, []);

  const prepare = async () => {
    if (!selectedId) return;
    setBusy(true);
    setErr('');
    try {
      const p = await api.sv2Prepare({
        content,
        opts: { workIdx: 0, vocalsOnly: true, autoExpr: false, language: 'mandarin' },
        instanceId: selectedId,
        fileGuardKey,
      });
      setPlan(p);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const confirmPush = async () => {
    if (!plan) return;
    setBusy(true);
    setErr('');
    try {
      const r = await api.sv2Confirm(plan.confirmToken);
      setResult(r);
      setPlan(null);
      showToast(`已成功推送 ${r.notesWritten} 个音符至 SV2（声库配置已保留）`, 'success');
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalShell
      title={<><Mic2 size={15} /> 推送至 Synthesizer V Studio 2 Pro</>}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>关闭</button>
          {!plan ? (
            <button className="btn btn-primary" onClick={() => void prepare()} disabled={busy || !selectedId}>
              {busy ? '生成预览…' : '第一步：生成写入确认单'}
            </button>
          ) : (
            <button className="btn btn-success" onClick={() => void confirmPush()} disabled={busy}>
              {busy ? '写入中…' : '第二步：确认写入目标 SV2 工程'}
            </button>
          )}
        </>
      }
    >
      <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
        使用纯 C99 <code>tymp2svp.exe --emit-payload-json</code> 计算音符与精确 blicks；通过 <code>sv2-realtime-bridge</code> v2.0 推送，<strong>严格保留目标轨道原有声库与音色参数</strong>，并注入 Lua 文件名守卫防止写错多开窗口。
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span style={{ fontSize: 11, color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
          Bridge: {bridgeDir || '未检测到'}
        </span>
        <button className="btn btn-sm btn-ghost-border" onClick={() => void scan()}>
          <RefreshCw size={11} /> 扫描在线实例
        </button>
      </div>

      {instances.length === 0 ? (
        <div style={{ padding: 12, borderRadius: 7, background: 'var(--bg-panel-alt)', fontSize: 12, color: 'var(--text-muted)' }}>
          当前未发现在线 SV2 实例。如需离线交付，请使用「导出 → Synthesizer V 2 (.svp)」。
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {instances.map((ins) => (
            <div
              key={ins.instanceId}
              onClick={() => {
                setSelectedId(ins.instanceId);
                setFileGuardKey(ins.projectFile.split(/[/\\]/).pop() || '');
                setPlan(null);
              }}
              style={{
                padding: '8px 10px',
                borderRadius: 7,
                cursor: 'pointer',
                border: `1.5px solid ${selectedId === ins.instanceId ? 'var(--accent)' : 'var(--border-subtle)'}`,
                background: selectedId === ins.instanceId ? 'var(--accent-soft)' : 'var(--bg-panel-alt)',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 700, fontSize: 12 }}>
                <span>{ins.label || ins.instanceId}</span>
                <span className={`badge ${ins.online ? 'badge-success' : 'badge-danger'}`}>
                  {ins.online ? 'ONLINE' : 'OFFLINE'}
                </span>
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', fontFamily: 'var(--font-mono)' }}>
                {ins.projectFile || '(未保存工程)'}
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="field">
        <label>Lua 文件名守卫关键字 (fileGuardKey · 不匹配将中止写入)</label>
        <input value={fileGuardKey} onChange={(e) => setFileGuardKey(e.target.value)} placeholder="如：七百年后改词.svp" />
      </div>

      {plan && (
        <div style={{ padding: 10, borderRadius: 8, background: 'var(--warn-soft)', border: '1px solid var(--warn)', fontSize: 12 }}>
          <div style={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
            <AlertTriangle size={14} /> 写前二次确认（保留声库 · 自动清空旧主音符）
          </div>
          <div>目标实例：<code>{plan.instanceId}</code> ({plan.label})</div>
          <div>目标工程：<code>{plan.projectFile || '未命名'}</code></div>
          <div>写入规模：{plan.trackMappings.length} 轨 · 共 {plan.totalNotes} 音符 · {plan.meterCount} 拍号 · {plan.tempoCount} 速度点</div>
        </div>
      )}

      {result && (
        <div style={{ padding: 10, borderRadius: 8, background: 'var(--success-soft)', border: '1px solid var(--success)', fontSize: 12 }}>
          <div style={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6 }}>
            <CheckCircle2 size={14} /> 已更新 {result.tracksUpdated} 轨，共写入 {result.notesWritten} 个音符
          </div>
          {result.polyphoneHints?.length > 0 && (
            <div style={{ marginTop: 6, fontSize: 11 }}>
              <strong>多音字提示（建议在 SV2 中核对拼音）：</strong>
              {result.polyphoneHints.map((h, i) => (
                <div key={i}>• [{h.track} #{h.index}] 「{h.lyric}」— {h.hint}</div>
              ))}
            </div>
          )}
        </div>
      )}

      {err && <div style={{ color: 'var(--danger)', fontSize: 12 }}>{err}</div>}
    </ModalShell>
  );
};

/* ── 5. tympTools Modals (Remeter & Add Track/Group) ────────────────────── */
const RemeterModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const content = useStudioStore((s) => s.content);
  const setContentRaw = useStudioStore((s) => s.setContentRaw);
  const showToast = useStudioStore((s) => s.showToast);
  const [group, setGroup] = useState(1);
  const [meter, setMeter] = useState('3/4');
  const [busy, setBusy] = useState(false);

  const apply = async () => {
    setBusy(true);
    try {
      const res = await api.runTool(content, 'remeter', ['-g', String(group), '-m', meter]);
      setContentRaw(res.content, `重排拍号 ${meter}`);
      showToast(res.log || `已重排 Group #${group} 为 ${meter}`, 'success');
      onClose();
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), 'danger');
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalShell
      title="tympTools · 重排拍号与标尺 (remeter)"
      width={420}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn btn-primary" onClick={() => void apply()} disabled={busy}>
            {busy ? '处理中…' : '执行并压入 Undo'}
          </button>
        </>
      }
    >
      <div className="grid-2">
        <div className="field">
          <label>段落序号 (1-based)</label>
          <input type="number" min={1} value={group} onChange={(e) => setGroup(+e.target.value || 1)} />
        </div>
        <div className="field">
          <label>目标拍号</label>
          <select value={meter} onChange={(e) => setMeter(e.target.value)}>
            {['4/4', '3/4', '2/4', '6/8', '2/2', '5/4', '7/8'].map((m) => (
              <option key={m} value={m}>{m}</option>
            ))}
          </select>
        </div>
      </div>
    </ModalShell>
  );
};

const AddTrackModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const content = useStudioStore((s) => s.content);
  const setContentRaw = useStudioStore((s) => s.setContentRaw);
  const showToast = useStudioStore((s) => s.showToast);
  const [subcmd, setSubcmd] = useState<'add-accomp' | 'add-harmony' | 'add-group'>('add-accomp');
  const [instId, setInstId] = useState('STR');
  const [instName, setInstName] = useState('String Ensemble 1');
  const [octave, setOctave] = useState(4);
  const [busy, setBusy] = useState(false);

  const apply = async () => {
    setBusy(true);
    try {
      const args =
        subcmd === 'add-accomp'
          ? ['-id', instId, '-name', instName, '-oct', String(octave)]
          : [];
      const res = await api.runTool(content, subcmd, args);
      setContentRaw(res.content, `tympTools ${subcmd}`);
      showToast(res.log || `已执行 ${subcmd}（自动同步 @lN 行号引用）`, 'success');
      onClose();
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), 'danger');
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalShell
      title="tympTools · 新增声部 / 段落（自动重编号 @lN）"
      width={460}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn btn-primary" onClick={() => void apply()} disabled={busy}>
            {busy ? '处理中…' : '插入并压入 Undo'}
          </button>
        </>
      }
    >
      <div className="field">
        <label>操作类型</label>
        <select value={subcmd} onChange={(e) => setSubcmd(e.target.value as typeof subcmd)}>
          <option value="add-accomp">新增伴奏声部 (add-accomp)</option>
          <option value="add-harmony">新增和声声部 (add-harmony)</option>
          <option value="add-group">追加新段落组 (add-group)</option>
        </select>
      </div>
      {subcmd === 'add-accomp' && (
        <div className="grid-3">
          <div className="field">
            <label>乐器 ID</label>
            <input value={instId} onChange={(e) => setInstId(e.target.value)} />
          </div>
          <div className="field">
            <label>GM 乐器名</label>
            <input value={instName} onChange={(e) => setInstName(e.target.value)} />
          </div>
          <div className="field">
            <label>基准八度</label>
            <input type="number" min={1} max={7} value={octave} onChange={(e) => setOctave(+e.target.value || 4)} />
          </div>
        </div>
      )}
    </ModalShell>
  );
};

/* ── 6. Tier-4 Elevation Modal (Full-Access AI secondary auth) ──────────── */
const ElevateModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const [secret, setSecret] = useState('');
  const [ttl, setTtl] = useState(60);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const refreshAuth = useStudioStore((s) => s.refreshAuth);
  const showToast = useStudioStore((s) => s.showToast);

  const submit = async () => {
    setBusy(true);
    setErr('');
    try {
      await api.aiElevate(secret, ttl);
      await refreshAuth();
      useStudioStore.setState({ permissionMode: 'host-unrestricted' });
      showToast(`已开启 AI 全权限无限制模式 (${ttl} 分钟)`, 'warn');
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalShell
      title={<><ShieldAlert size={16} color="var(--danger)" /> 二次确认：开启 AI 全权限 (Full-Access)</>}
      width={440}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn btn-danger" onClick={() => void submit()} disabled={busy || !secret}>
            {busy ? '验证中…' : '确认提权'}
          </button>
        </>
      }
    >
      <div style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
        即将切换至 <strong>④ host-unrestricted</strong>：调用 <code>agy --mode auto --dangerously-skip-permissions</code>（无沙箱）。服务端仍会强制执行：
        <ul style={{ margin: '6px 0 0 18px', padding: 0 }}>
          <li>每轮自动生成 Pre-Turn 快照与一键回滚</li>
          <li>全量工具调用写入 <code>.tymp-audit.jsonl</code></li>
          <li>随时可点击红色「终止 AI」强杀整棵进程树</li>
        </ul>
      </div>
      <div className="grid-2">
        <div className="field">
          <label>再次输入登录密码</label>
          <input type="password" autoFocus value={secret} onChange={(e) => setSecret(e.target.value)} />
        </div>
        <div className="field">
          <label>提权有效期 (TTL)</label>
          <select value={ttl} onChange={(e) => setTtl(+e.target.value)}>
            <option value={15}>15 分钟</option>
            <option value={30}>30 分钟</option>
            <option value={60}>60 分钟</option>
            <option value={180}>180 分钟</option>
          </select>
        </div>
      </div>
      {err && <div style={{ color: 'var(--danger)', fontSize: 12 }}>{err}</div>}
    </ModalShell>
  );
};

/* ── 7. Command Palette (Ctrl+K) ────────────────────────────────────────── */
const CommandPalette: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const st = useStudioStore();
  const [q, setQ] = useState('');
  const [idx, setIdx] = useState(0);

  const actions = useMemo(
    () => [
      { label: '切换 EDIT / AUX-INS 机动行插入模式', kbd: 'Insert', run: () => st.toggleEditMode() },
      { label: '切换垂直音高显示（八度阶梯 / 七声 / 十二半音）', kbd: 'Ctrl+Shift+O', run: () => st.cyclePitchMode() },
      { label: '切换附加行显示（自动 / 展开 / 紧凑）', kbd: 'Alt+A', run: () => st.cycleAuxMode() },
      { label: '切换源码分屏对照 (.tymp)', kbd: 'Ctrl+\\', run: () => st.toggleRawSplit() },
      { label: '切换全局统一八度标尺', kbd: '', run: () => st.toggleGlobalOctaveLock() },
      { label: '显示/隐藏展开标记虚影音符', kbd: '', run: () => st.toggleGhostNotes() },
      { label: '保存当前乐谱（无损 .tymp）', kbd: 'Ctrl+S', run: () => void st.saveCurrentFile('manual') },
      { label: '导出中心 (C99 .svp / MusicXML / PDF / 简谱 / MIDI)', kbd: '', run: () => st.setModal('export') },
      { label: '推送主唱至 Synthesizer V 2 (SV2 Bridge)', kbd: '', run: () => st.setModal('sv2-push') },
      { label: '新建 .tymp 乐谱向导', kbd: '', run: () => st.setModal('new-score') },
      { label: '新增声部 / 段落 (tympTools)', kbd: '', run: () => st.setModal('add-track') },
      { label: '重排拍号与标尺 (tympTools remeter)', kbd: '', run: () => st.setModal('remeter') },
      { label: '打开混音台 Mixer', kbd: '', run: () => st.setBottomTab('mixer') },
      { label: '打开简谱矢量预览', kbd: '', run: () => st.setBottomTab('jianpu') },
      { label: '打开诊断面板 Problems', kbd: '', run: () => st.setBottomTab('problems') },
      { label: '切换 Dark Studio / Light Engraving 主题', kbd: '', run: () => st.toggleTheme() },
      { label: '快捷键指南', kbd: '?', run: () => st.setModal('keymap') },
    ],
    [st]
  );

  const list = actions.filter((a) => !q || a.label.toLowerCase().includes(q.toLowerCase()));

  return (
    <div className="modal-backdrop" onMouseDown={onClose} style={{ alignItems: 'start', paddingTop: '12vh' }}>
      <div className="modal-card" style={{ width: 520 }} onMouseDown={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 14px', borderBottom: '1px solid var(--border-subtle)' }}>
          <Search size={15} color="var(--text-muted)" />
          <input
            autoFocus
            value={q}
            onChange={(e) => { setQ(e.target.value); setIdx(0); }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') onClose();
              else if (e.key === 'ArrowDown') { e.preventDefault(); setIdx((i) => (i + 1) % Math.max(1, list.length)); }
              else if (e.key === 'ArrowUp') { e.preventDefault(); setIdx((i) => (i - 1 + list.length) % Math.max(1, list.length)); }
              else if (e.key === 'Enter' && list[idx]) { onClose(); list[idx].run(); }
            }}
            placeholder="输入命令名称搜索…"
            style={{ flex: 1, border: 'none', outline: 'none', background: 'transparent', fontSize: 13.5 }}
          />
        </div>
        <div style={{ maxHeight: 320, overflowY: 'auto', padding: '4px 0' }}>
          {list.map((a, i) => (
            <div
              key={a.label}
              className={`ac-item ${i === idx ? 'selected' : ''}`}
              style={{ padding: '7px 14px' }}
              onMouseEnter={() => setIdx(i)}
              onClick={() => { onClose(); a.run(); }}
            >
              <span>{a.label}</span>
              {a.kbd && <span className="badge badge-info">{a.kbd}</span>}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};

/* ── 8. Keymap Help Modal ───────────────────────────────────────────────── */
const KeymapHelpModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const rows: [string, string][] = [
    ['左键任意空白格', '虚拟光标直达（不污染文件；键入时按需补空格）'],
    ['Tab', '智能跳到下一整拍（自动适配当前段拍号与 accu）'],
    ['Shift + Tab', '智能跳到下半拍（可在工具栏切为 Back-Tab 退一拍）'],
    ['Alt + ← / →', '逐拍左/右移动；Ctrl + ← / → 逐小节移动'],
    ['Backspace', 'EDIT 模式下若与上一拍间全为空格，一键退回上一拍'],
    ['Insert', '切换 EDIT 记谱模式 ↔ AUX-INS 机动行/歌词插入模式'],
    [". ' * + - ~ (AUX-INS)", '向最近空机动行写入升降八度/变音，满行自动插行并重编号 @lN'],
    ['Backspace / Del (AUX-INS)', '弹出最上方机动符号（若为自动新建空行则自动折叠）'],
    ['" / L / 中文输入法 (AUX-INS)', '在音符正下方弹出单音歌词气泡 LyricPill（EDIT 模式按 Ctrl+L）'],
    ['Alt + ↑ / ↓', '快捷升/降八度（自动写 \' 或 . 并播放新音高）'],
    ['Ctrl + Space', '呼出智能补全（和弦/顺阶/标记模板/吉他指板/指令/@lN）'],
    ['Alt + P (补全窗内)', '即时试听当前高亮和弦'],
    ['Ctrl + C / V', '连同联动机动行一起复制/粘贴（Ctrl+Shift+V 仅粘贴数字）'],
    ['Ctrl + Shift + O', '切换 八度阶梯 / 七声音阶轮廓 / 十二半音轮廓'],
    ['Alt + A', '切换 附加行 自动折叠 / 全部展开 / 紧凑角标'],
    ['Ctrl + \\', '打开/关闭 .tymp 原始文本分屏对照'],
    ['Ctrl + K', '打开命令面板'],
    ['Ctrl + S / Z / Y', '无损保存 / 原子撤销 / 重做'],
  ];
  return (
    <ModalShell title="Tymp Studio 快捷键指南" width={580} onClose={onClose}>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
        <tbody>
          {rows.map(([k, d]) => (
            <tr key={k} style={{ borderBottom: '1px solid var(--border-subtle)' }}>
              <td style={{ padding: '6px 8px', fontFamily: 'var(--font-mono)', fontWeight: 700, whiteSpace: 'nowrap', color: 'var(--accent)' }}>
                {k}
              </td>
              <td style={{ padding: '6px 8px', color: 'var(--text-secondary)' }}>{d}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </ModalShell>
  );
};

export const StudioModals: React.FC = () => {
  const modal = useStudioStore((s) => s.modal);
  const setModal = useStudioStore((s) => s.setModal);
  const close = () => setModal(null);

  if (!modal) return null;
  if (modal === 'new-score') return <NewScoreModal onClose={close} />;
  if (modal === 'export') return <ExportModal onClose={close} />;
  if (modal === 'sv2-push') return <Sv2PushModal onClose={close} />;
  if (modal === 'remeter') return <RemeterModal onClose={close} />;
  if (modal === 'add-track') return <AddTrackModal onClose={close} />;
  if (modal === 'elevate') return <ElevateModal onClose={close} />;
  if (modal === 'palette') return <CommandPalette onClose={close} />;
  if (modal === 'keymap') return <KeymapHelpModal onClose={close} />;
  return null;
};
