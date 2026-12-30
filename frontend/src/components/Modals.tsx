import React, { Suspense, lazy, useEffect, useMemo, useState } from 'react';
import { SCORE_TEMPLATES, type ScoreTemplateSpec } from './modals/ScoreTemplates';

const LazySnapshotHistoryModal = lazy(() => import('./modals/SnapshotHistoryModal'));
const LazyTransposeModal = lazy(() => import('./modals/TransposeModal'));
const LazyByokAiModal = lazy(() => import('./modals/ByokAiModal'));
const LazyArrangingToolsModal = lazy(() => import('./modals/ArrangingToolsModal'));
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  Lock,
  Mic2,
  Moon,
  Palette,
  Play,
  RefreshCw,
  Search,
  Settings,
  ShieldAlert,
  Sun,
  Trash2,
  X,
} from 'lucide-react';
import { api, desktopCloud, engineController, isWailsDesktop, svsApi, type ApiError } from '../api/client';
import { audioEngine } from '../audio/AudioEngine';
import { renderOfflineMixdownWav, renderOfflineStemsZip } from '../audio/offlineMixdown';
import { exportNativeFile, isCapacitorNative } from '../platform/mobileBridge';
import {
  canEncryptCredentialsLocally,
  clearSavedCredential,
  credentialStorageBackendLabel,
  isRememberPasswordEnabled,
  loadSavedCredential,
  saveCredential,
  setRememberPasswordEnabled,
} from '../api/savedCredentials';
import { loadRememberedAccount, saveRememberedAccount } from '../api/serverProfiles';
import type { Sv2Instance, Sv2PushPlan } from '../api/types';
import { DesktopCloudSyncModal } from './DesktopCloudSyncModal';
import { AppUpdateModal } from './AppUpdateModal';
import { MarkdownView } from './MarkdownView';
import { ServerPairModal } from './ServerPairModal';
import { ThemeModal } from './ThemeSwitcher';
import { VocalSynthModal } from './VocalSynthModal';
import { defaults, describeKey, keyLabels, keyNames, scopes, type EditKey, type GridKeys } from '../editor/gridKeys';
import { useStudioStore } from '../store/studioStore';

const VALID_BEAT_TYPES = new Set([1, 2, 4, 8, 16, 32]);

function validateMeterPair(beats: number, beatType: number): string | null {
  if (!Number.isInteger(beats) || beats < 1 || beats > 64) {
    return '拍号分子必须是 1–64 的整数';
  }
  if (!VALID_BEAT_TYPES.has(beatType)) {
    return '拍号分母仅支持 1 / 2 / 4 / 8 / 16 / 32';
  }
  if ((16 * beats) % beatType !== 0) {
    return `拍号 ${beats}/${beatType} 每小节为 ${(16 * beats) / beatType} 列，无法对齐 1/16 整数列网格（如 6/32=3 列合法，5/32 非法）`;
  }
  return null;
}

const ModalShell: React.FC<{
  title: React.ReactNode;
  onClose: () => void;
  width?: number;
  zIndex?: number;
  footer?: React.ReactNode;
  children: React.ReactNode;
}> = ({ title, onClose, width = 620, zIndex, footer, children }) => {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  return (
    <div className="modal-backdrop" style={zIndex ? { zIndex } : undefined} onMouseDown={onClose}>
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
};

/* ── 1. Login / Register Screen (Multi-user Account + Legacy Admin Secret) ─ */
export const LoginScreen: React.FC = () => {
  const boot = useStudioStore((s) => s.boot);
  const auth = useStudioStore((s) => s.auth);
  const sessionExpiredNotice = useStudioStore((s) => s.sessionExpiredNotice);
  const clearSessionExpiredNotice = useStudioStore((s) => s.clearSessionExpiredNotice);
  const showToast = useStudioStore((s) => s.showToast);
  const theme = useStudioStore((s) => s.theme);
  const toggleTheme = useStudioStore((s) => s.toggleTheme);
  const accountsEnabled = auth?.accountsEnabled !== false;
  const allowRegister = auth?.allowRegister !== false && accountsEnabled;

  const activeProfile = engineController.getActiveProfile();
  const engineMode = engineController.getMode();
  const targetServerUrl = activeProfile?.url || '';
  const canEncryptPw = canEncryptCredentialsLocally();

  const initialRemember = useMemo(() => loadRememberedAccount(), []);
  const [tab, setTab] = useState<'login' | 'register' | 'secret'>(accountsEnabled ? 'login' : 'secret');
  const [showThemePicker, setShowThemePicker] = useState(false);
  const [username, setUsername] = useState(initialRemember.username);
  const [rememberMe, setRememberMe] = useState(initialRemember.remember);
  const [rememberPassword, setRememberPassword] = useState(() => canEncryptPw && isRememberPasswordEnabled());
  const [hasSavedCred, setHasSavedCred] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [secret, setSecret] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!accountsEnabled && tab !== 'secret') setTab('secret');
    else if (!allowRegister && tab === 'register') setTab('login');
  }, [accountsEnabled, allowRegister, tab]);

  useEffect(() => {
    let alive = true;
    void loadSavedCredential(targetServerUrl).then((cred) => {
      if (!alive) return;
      if (cred) {
        setHasSavedCred(true);
        setRememberPassword(true);
        setUsername((prev) => prev || cred.username);
        setPassword((prev) => prev || cred.password);
      } else {
        setHasSavedCred(false);
      }
    });
    return () => {
      alive = false;
    };
  }, [targetServerUrl]);

  const handleClearSavedCred = async () => {
    await clearSavedCredential(targetServerUrl);
    setRememberPasswordEnabled(false);
    setRememberPassword(false);
    setHasSavedCred(false);
    setPassword('');
    showToast('已清除本机保存的加密密码', 'info');
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    if (tab === 'secret') {
      if (!secret.trim()) return;
      setBusy(true);
      try {
        await api.login(secret.trim(), rememberMe);
        saveRememberedAccount(rememberMe, rememberMe ? loadRememberedAccount().username : '');
        clearSessionExpiredNotice();
        await boot();
      } catch (ex) {
        setErr(ex instanceof Error ? ex.message : '认证失败');
      } finally {
        setBusy(false);
      }
      return;
    }

    const u = username.trim();
    if (!u || !password) {
      setErr('请输入用户名和密码');
      return;
    }
    if (tab === 'register') {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{2,31}$/.test(u)) {
        setErr('用户名须为 3–32 位字母、数字、下划线或连字符，且以字母/数字开头');
        return;
      }
      if (password.length < 6) {
        setErr('密码长度至少 6 位');
        return;
      }
      if (password !== confirmPassword) {
        setErr('两次输入的密码不一致');
        return;
      }
    }

    setBusy(true);
    try {
      if (tab === 'register') {
        const res = await api.registerAccount(u, password, inviteCode.trim(), rememberMe);
        const finalUser = res.username || u;
        saveRememberedAccount(rememberMe, finalUser);
        setRememberPasswordEnabled(rememberPassword && canEncryptPw);
        if (rememberPassword && canEncryptPw) {
          await saveCredential(targetServerUrl, finalUser, password);
        } else {
          await clearSavedCredential(targetServerUrl);
        }
        clearSessionExpiredNotice();
        showToast(
          res.aiAccess
            ? `欢迎 @${finalUser}，已解锁 AI 辅助编曲`
            : `注册成功 @${finalUser}（已联机；可在 AI 面板随时输入邀请码解锁 AI）`,
          'success'
        );
      } else {
        const res = await api.loginAccount(u, password, rememberMe);
        const finalUser = res.username || u;
        saveRememberedAccount(rememberMe, finalUser);
        setRememberPasswordEnabled(rememberPassword && canEncryptPw);
        if (rememberPassword && canEncryptPw) {
          await saveCredential(targetServerUrl, finalUser, password);
        } else {
          await clearSavedCredential(targetServerUrl);
        }
        clearSessionExpiredNotice();
      }
      await boot();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : tab === 'register' ? '注册失败' : '用户名或密码错误');
    } finally {
      setBusy(false);
    }
  };

  const enterOffline = async () => {
    engineController.setMode('offline');
    await boot();
  };

  const tabBtnStyle = (active: boolean): React.CSSProperties => ({
    flex: 1,
    height: 30,
    fontSize: 12,
    fontWeight: active ? 700 : 500,
    borderRadius: 6,
    border: active ? '1px solid var(--accent)' : '1px solid var(--border-subtle)',
    background: active ? 'var(--accent-soft)' : 'transparent',
    color: active ? 'var(--accent)' : 'var(--text-secondary)',
    cursor: 'pointer',
  });

  return (
    <div style={{ width: '100%', height: '100%', display: 'grid', placeItems: 'center', background: 'var(--bg-frame)', padding: 14, overflowY: 'auto', position: 'relative' }}>
      <div className="login-theme-bar">
        <button
          type="button"
          className="btn btn-ghost-border"
          style={{ minHeight: 36, padding: '0 10px', borderRadius: 999, fontSize: 12 }}
          onClick={toggleTheme}
          data-testid="login-theme-toggle"
        >
          {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
          {theme === 'dark' ? '日间模式' : '夜间模式'}
        </button>
        <button
          type="button"
          className="btn btn-icon btn-ghost-border"
          style={{ minWidth: 36, minHeight: 36, borderRadius: 999 }}
          onClick={() => setShowThemePicker(true)}
          aria-label="选择主题配色"
          title="选择主题配色与跟随系统"
        >
          <Palette size={14} />
        </button>
      </div>
      {showThemePicker && <ThemeModal onClose={() => setShowThemePicker(false)} />}
      <form
        onSubmit={submit}
        className="modal-card"
        style={{ width: 'min(400px, 94vw)', padding: 24, display: 'flex', flexDirection: 'column', gap: 12 }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span className="brand-dot" style={{ width: 34, height: 34, fontSize: 18 }}>T</span>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 800, fontSize: 16 }}>Tymp Studio</div>
            <div style={{ fontSize: 11, color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {activeProfile ? `连接节点：${activeProfile.url}` : '远程乐谱工作站 · 账号联机'}
            </div>
          </div>
        </div>

        {sessionExpiredNotice && (
          <div
            data-testid="session-expired-banner"
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: 8,
              padding: '8px 10px',
              borderRadius: 7,
              background: 'rgba(245, 158, 11, 0.14)',
              border: '1px solid rgba(245, 158, 11, 0.45)',
              color: 'var(--warn)',
              fontSize: 12,
              lineHeight: 1.45,
            }}
          >
            <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>{sessionExpiredNotice}</span>
          </div>
        )}

        {accountsEnabled && (
          <div style={{ display: 'flex', gap: 6 }}>
            <button type="button" style={tabBtnStyle(tab === 'login')} onClick={() => { setTab('login'); setErr(''); }}>
              账号登录
            </button>
            {allowRegister && (
              <button type="button" style={tabBtnStyle(tab === 'register')} onClick={() => { setTab('register'); setErr(''); }}>
                注册账号
              </button>
            )}
            <button type="button" style={tabBtnStyle(tab === 'secret')} onClick={() => { setTab('secret'); setErr(''); }}>
              密钥/Token
            </button>
          </div>
        )}

        {tab === 'secret' ? (
          <div className="field">
            <label>管理员密码 / Bearer Token</label>
            <input
              type="password"
              autoFocus
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              placeholder="输入服务端 --password 或令牌"
            />
          </div>
        ) : (
          <>
            <div className="field">
              <label>用户名</label>
              <input
                type="text"
                autoFocus={!initialRemember.username}
                autoComplete="username"
                autoCapitalize="none"
                autoCorrect="off"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="3–32 位字母/数字/_/-（每人独立曲库）"
              />
            </div>
            <div className="field">
              <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                <span>密码</span>
                {hasSavedCred && tab === 'login' && (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost-border"
                    style={{ height: 20, padding: '0 6px', fontSize: 10.5, gap: 3 }}
                    onClick={() => void handleClearSavedCred()}
                    title="清除本机保存的加密密码"
                  >
                    <Trash2 size={10} /> 清除已存密码
                  </button>
                )}
              </label>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <input
                  style={{ flex: 1 }}
                  type={showPassword ? 'text' : 'password'}
                  autoFocus={Boolean(initialRemember.username)}
                  autoComplete={tab === 'register' ? 'new-password' : 'current-password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={tab === 'register' ? '至少 6 位密码' : '输入账号密码'}
                />
                <button
                  type="button"
                  className="btn btn-icon btn-ghost-border"
                  style={{ width: 34, height: 34, flexShrink: 0 }}
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? '隐藏密码' : '显示密码'}
                  title={showPassword ? '隐藏密码' : '显示密码'}
                >
                  {showPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>
            </div>
            {tab === 'register' && (
              <>
                <div className="field">
                  <label>确认密码</label>
                  <input
                    type="password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="再次输入密码"
                  />
                </div>
                <div className="field">
                  <label>AI 邀请码（选填 · 一次验证永久有效）</label>
                  <input
                    type="password"
                    value={inviteCode}
                    onChange={(e) => setInviteCode(e.target.value)}
                    placeholder="留空可正常联机同步；填入即解锁 AI 编曲"
                  />
                  <span style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 2 }}>
                    无邀请码仍可使用云端独立曲库与离线同步，日后也可在 AI 面板随时解锁。
                  </span>
                </div>
              </>
            )}
          </>
        )}

        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <label
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 7,
              fontSize: 12,
              color: 'var(--text-secondary)',
              cursor: 'pointer',
              userSelect: 'none',
            }}
          >
            <input
              type="checkbox"
              checked={rememberMe}
              onChange={(e) => {
                const checked = e.target.checked;
                setRememberMe(checked);
                if (!checked) saveRememberedAccount(false, '');
              }}
            />
            <span>
              保持登录（<strong>30 天</strong>免重复登录，重启服务端不掉线）
            </span>
          </label>
          {tab !== 'secret' && (
            <label
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 7,
                fontSize: 12,
                color: canEncryptPw ? 'var(--text-secondary)' : 'var(--text-muted)',
                cursor: canEncryptPw ? 'pointer' : 'not-allowed',
                userSelect: 'none',
              }}
              title={credentialStorageBackendLabel()}
            >
              <input
                type="checkbox"
                disabled={!canEncryptPw}
                checked={canEncryptPw && rememberPassword}
                onChange={(e) => {
                  const checked = e.target.checked;
                  setRememberPassword(checked);
                  setRememberPasswordEnabled(checked);
                  if (!checked) {
                    setHasSavedCred(false);
                    void clearSavedCredential(targetServerUrl);
                  }
                }}
              />
              <span>
                记住密码（{credentialStorageBackendLabel()}）
              </span>
            </label>
          )}
        </div>

        {err && <div style={{ color: 'var(--danger)', fontSize: 12, lineHeight: 1.4 }}>{err}</div>}

        <button type="submit" className="btn btn-primary" style={{ height: 36 }} disabled={busy}>
          <Lock size={14} />{' '}
          {busy
            ? tab === 'register'
              ? '注册中…'
              : '验证中…'
            : tab === 'register'
              ? '注册并开始联机'
              : tab === 'login'
                ? '登录并同步'
                : '解锁工作站'}
        </button>

        {(engineMode === 'hybrid' || activeProfile) && (
          <button
            type="button"
            className="btn btn-ghost-border"
            style={{ height: 33, fontSize: 12 }}
            disabled={busy}
            onClick={() => void enterOffline()}
          >
            暂不登录，切换离线单机模式
          </button>
        )}
      </form>
    </div>
  );
};

/* ── 2. New Score Wizard ────────────────────────────────────────────────── */
const NewScoreModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const instruments = useStudioStore((s) => s.instruments);
  const refreshFiles = useStudioStore((s) => s.refreshFiles);
  const openFile = useStudioStore((s) => s.openFile);
  const guardUnsavedChanges = useStudioStore((s) => s.guardUnsavedChanges);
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
  const [err, setErr] = useState('');

  const createFromTemplate = async (tpl: ScoreTemplateSpec) => {
    setErr('');
    const trimmed = fileName.trim() || `${tpl.id}.tymp`;
    const proceed = await guardUnsavedChanges(`套用模板「${tpl.name}」`);
    if (!proceed) return;
    setBusy(true);
    try {
      const target = trimmed.endsWith('.tymp') || trimmed.endsWith('.txt') ? trimmed : trimmed + '.tymp';
      const body = tpl.build({
        title: title.trim() || tpl.name,
        author: author.trim(),
        key: tpl.key,
        beats: tpl.beats,
        beatType: tpl.beatType,
        tempo: tpl.tempo,
      });
      await api.saveFile(target, body, 'template-create', { createOnly: true });
      await refreshFiles();
      await openFile(target, { force: true });
      showToast(`已按模板「${tpl.name}」创建 ${target}`, 'success');
      onClose();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setErr(msg);
      showToast(`模板创建失败: ${msg}`, 'danger');
    } finally {
      setBusy(false);
    }
  };

  const protos = instruments?.prototypes ?? [];
  const filtered = protos.filter((p) => {
    if (!filter) return true;
    return `${p.id} ${p.name} ${p.chinese}`.toLowerCase().includes(filter.toLowerCase());
  });

  const create = async () => {
    setErr('');
    const trimmed = fileName.trim();
    if (!trimmed) {
      setErr('请输入文件名');
      return;
    }
    const meterErr = validateMeterPair(beats, beatType);
    if (meterErr) {
      setErr(meterErr);
      return;
    }
    const proceed = await guardUnsavedChanges('新建乐谱');
    if (!proceed) return;
    setBusy(true);
    try {
      const target = trimmed.endsWith('.tymp') || trimmed.endsWith('.txt') ? trimmed : trimmed + '.tymp';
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
      await openFile(target, { force: true });
      showToast(`已创建 ${target}`, 'success');
      onClose();
    } catch (e) {
      const apiErr = e as Partial<ApiError> | null;
      const targetName = trimmed.endsWith('.tymp') || trimmed.endsWith('.txt') ? trimmed : trimmed + '.tymp';
      const rawMsg = e instanceof Error ? e.message : String(e);
      const msg =
        apiErr?.status === 409
          ? rawMsg && rawMsg.includes('保留本地新稿')
            ? rawMsg
            : `同名乐谱 "${targetName}" 已存在，已拒绝覆盖原稿，请更换文件名。`
          : rawMsg;
      setErr(msg);
      showToast(`创建失败: ${msg}`, 'danger');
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
      <div style={{ marginBottom: 10 }}>
        <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 5 }}>
          快速套用内置编曲模板（一键创建并打开）
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 6 }}>
          {SCORE_TEMPLATES.map((tpl) => (
            <button
              key={tpl.id}
              type="button"
              className="btn btn-sm btn-ghost-border"
              disabled={busy}
              onClick={() => void createFromTemplate(tpl)}
              style={{ flexDirection: 'column', alignItems: 'flex-start', padding: '6px 8px', height: 'auto', textAlign: 'left' }}
            >
              <span style={{ fontWeight: 700, fontSize: 12 }}>{tpl.name}</span>
              <span style={{ fontSize: 10.5, color: 'var(--text-muted)', whiteSpace: 'normal', lineHeight: 1.3 }}>
                {tpl.desc}
              </span>
            </button>
          ))}
        </div>
      </div>

      {err && (
        <div
          data-testid="new-score-error"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '7px 10px',
            borderRadius: 6,
            border: '1px solid var(--danger)',
            background: 'rgba(239, 68, 68, 0.12)',
            color: 'var(--danger)',
            fontSize: 12,
          }}
        >
          <AlertTriangle size={14} style={{ flexShrink: 0 }} />
          <span>{err}</span>
        </div>
      )}
      <div className="grid-3">
        <div className="field">
          <label>文件名</label>
          <input value={fileName} onChange={(e) => { setFileName(e.target.value); setErr(''); }} />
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
          <label>调号 Key（降调支持 bA / Ab / -A）</label>
          <select value={key} onChange={(e) => setKey(e.target.value)}>
            <optgroup label="大调 Major (12)">
              {[
                ['C', 'C 大调 (0)'],
                ['G', 'G 大调 (1♯)'],
                ['D', 'D 大调 (2♯)'],
                ['A', 'A 大调 (3♯)'],
                ['E', 'E 大调 (4♯)'],
                ['B', 'B 大调 (5♯)'],
                ['#F', '♯F 大调 (6♯)'],
                ['F', 'F 大调 (1♭)'],
                ['bB', '♭B 大调 (2♭)'],
                ['bE', '♭E 大调 (3♭)'],
                ['bA', '♭A 大调 (4♭ · bA / Ab)'],
                ['bD', '♭D 大调 (5♭ · bD / Db)'],
                ['bG', '♭G 大调 (6♭ · bG / Gb)'],
              ].map(([val, lbl]) => (
                <option key={val} value={val}>{lbl}</option>
              ))}
            </optgroup>
            <optgroup label="小调 Minor (12)">
              {[
                ['Am', 'a 小调 (0)'],
                ['Em', 'e 小调 (1♯)'],
                ['Bm', 'b 小调 (2♯)'],
                ['#Fm', '♯f 小调 (3♯)'],
                ['#Cm', '♯c 小调 (4♯)'],
                ['#Gm', '♯g 小调 (5♯)'],
                ['#Dm', '♯d 小调 (6♯)'],
                ['Dm', 'd 小调 (1♭)'],
                ['Gm', 'g 小调 (2♭)'],
                ['Cm', 'c 小调 (3♭)'],
                ['Fm', 'f 小调 (4♭)'],
                ['bBm', '♭b 小调 (5♭)'],
                ['bEm', '♭e 小调 (6♭)'],
              ].map(([val, lbl]) => (
                <option key={val} value={val}>{lbl}</option>
              ))}
            </optgroup>
          </select>
        </div>
        <div className="field">
          <label>拍号 Meter</label>
          <div style={{ display: 'flex', gap: 4 }}>
            <input type="number" min={1} max={64} value={beats} onChange={(e) => { setBeats(+e.target.value || 4); setErr(''); }} style={{ width: '50%' }} />
            <select value={beatType} onChange={(e) => { setBeatType(+e.target.value); setErr(''); }} style={{ width: '50%' }}>
              {[1, 2, 4, 8, 16, 32].map((b) => <option key={b} value={b}>{b}</option>)}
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
  { id: 'client-wav', ext: '.mix.wav', label: '纯端侧 WAV 混音 (.wav)', desc: '三端零依赖 48kHz/24-bit 离线混音（含 DiffSinger 人声 + SF3 + 混响）', tag: 'OFFLINE' },
  { id: 'client-stems', ext: '.stems.zip', label: '分轨 Stem ZIP (.zip)', desc: '纯端侧导出总混 + 纯伴奏 + 干声人声 + 逐声部 WAV 分轨', tag: 'STEMS' },
  { id: 'wav', ext: '.wav', label: 'WAV 音频 (MuseScore 4)', desc: 'MuseScore 4 离线渲染', needMs4: true },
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
  const works = ast?.works ?? [];
  const isMultiWork = works.length > 1;
  const [workSel, setWorkSel] = useState<'all' | number>('all');

  useEffect(() => {
    if (workSel !== 'all' && workSel >= works.length) {
      setWorkSel('all');
    }
  }, [works.length, workSel]);

  const curFmt = FORMATS.find((f) => f.id === format) ?? FORMATS[0];
  const baseName = (filePath.split('/').pop() || 'score').replace(/\.[^.]+$/, '');
  const singleFileAllWorks = format === 'tymp' || format === 'expanded';
  const exportAsZip = isMultiWork && workSel === 'all' && !singleFileAllWorks;
  const resolvedWorkIdx = typeof workSel === 'number' && workSel >= 0 && workSel < works.length ? workSel : 0;

  const buildReq = () => ({
    format,
    noLyrics,
    mirrorDynamics,
    ...(exportAsZip ? { allWorks: true } : { workIdx: resolvedWorkIdx, allWorks: false }),
    svpOpts: {
      workIdx: resolvedWorkIdx,
      vocalsOnly,
      tracks: selectedTracks.length ? selectedTracks : undefined,
      autoExpr,
      language,
      orphanLyric,
      chordPickBottom,
    },
    jianpuOpts: { workIdx: resolvedWorkIdx, measuresPerRow: 4, showChords: true, showLyrics: true },
  });

  const run = async (download: boolean) => {
    setBusy(true);
    setLog('');
    try {
      if (format === 'client-wav' || format === 'client-stems') {
        if (!ast) throw new Error('当前无有效乐谱 AST');
        const stMeta = useStudioStore.getState().meta;
        const mixOpts = {
          ast,
          workIdx: resolvedWorkIdx,
          sampleRate: 48000,
          bitDepth: (format === 'client-wav' ? 24 : 16) as 16 | 24,
          mixer: stMeta.mixer,
          vocalEngines: stMeta.vocalEngineByVoice,
          vocalSingers: stMeta.vocalSingerByVoice,
          vocalLangs: stMeta.vocalLangByVoice,
          vocalExpression: stMeta.vocalExpression,
          pronunciations: stMeta.lyricPronunciations,
          reverbPreset: stMeta.reverbPreset ?? 'off',
          chordAccompMode: stMeta.chordAccompMode ?? 'off',
          sf3Bytes: audioEngine.getCachedSf3Bytes(),
          svsFetcher: (req: Parameters<typeof svsApi.renderPhrase>[0]) => svsApi.renderPhrase(req),
          onProgress: (pct: number, stage: string) => setLog(`[${pct}%] ${stage}`),
        };
        let bytes: Uint8Array;
        let outName: string;
        let mime: string;
        if (format === 'client-wav') {
          const res = await renderOfflineMixdownWav(mixOpts);
          bytes = res.fullMixWav;
          outName = `${baseName}.mix.wav`;
          mime = 'audio/wav';
          setLog(`离线混音完成：${res.durationSec.toFixed(1)}s · 48kHz/24-bit · 峰值 ${res.peakDb.toFixed(1)} dBFS`);
        } else {
          const res = await renderOfflineStemsZip(mixOpts);
          bytes = res.zipBytes;
          outName = `${baseName}.stems.zip`;
          mime = 'application/zip';
          setLog(`分轨 Stem 打包完成：共 ${res.fileNames.length} 轨（${res.fileNames.join(', ')}）`);
        }
        if (isCapacitorNative()) {
          const saved = await exportNativeFile(outName, bytes, mime);
          if (saved) showToast(`已导出 ${saved}`, 'success');
        } else {
          const blob = new Blob([bytes.buffer as ArrayBuffer], { type: mime });
          const u = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = u;
          a.download = outName;
          a.click();
          setTimeout(() => URL.revokeObjectURL(u), 5000);
          showToast(`已导出 ${outName}`, 'success');
        }
        return;
      }
      if (download) {
        const fallback = exportAsZip ? baseName + '.zip' : baseName + curFmt.ext;
        const actual = await api.exportDownload(filePath, content, buildReq(), fallback);
        if (actual) showToast(`已下载 ${actual}`, 'success');
      } else {
        const res = await api.exportToWorkspace(filePath, content, buildReq());
        if (res.cancelled || !res.ok) {
          setLog(res.log || '已取消导出');
        } else {
          setLog(res.log || `已写入 ${res.outPath}`);
          await refreshFiles();
          showToast(`已导出至工作区: ${res.outPath}`, 'success');
        }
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
          <button
            className="btn btn-ghost-border"
            onClick={() => void run(false)}
            disabled={busy || format === 'client-wav' || format === 'client-stems'}
            title={
              format === 'client-wav' || format === 'client-stems'
                ? '纯端侧音频在本地设备生成，请使用右侧下载导出按钮'
                : undefined
            }
          >
            保存到服务端工作区
          </button>
          <button className="btn btn-primary" onClick={() => void run(true)} disabled={busy}>
            <Download size={13} /> {busy ? '导出中…' : exportAsZip ? '下载 .zip' : `下载 ${curFmt.ext}`}
          </button>
        </>
      }
    >
      {isMultiWork && (
        <div
          className="field"
          style={{
            padding: '8px 10px',
            borderRadius: 7,
            background: 'var(--bg-panel-alt)',
            border: '1px solid var(--border-subtle)',
          }}
        >
          <label>导出作品范围（当前文件包含 {works.length} 首作品）</label>
          <select
            value={workSel === 'all' ? 'all' : String(workSel)}
            onChange={(e) => setWorkSel(e.target.value === 'all' ? 'all' : Number(e.target.value))}
          >
            <option value="all">全部作品打包 (.zip · 共 {works.length} 首)</option>
            {works.map((w, i) => (
              <option key={w.index ?? i} value={String(i)}>
                仅导出第 {i + 1} 首：{w.title || '未命名作品'}
              </option>
            ))}
          </select>
        </div>
      )}
      <div className="grid-2" style={{ gap: 6 }}>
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
              {(ast?.voices ?? []).filter((v) => !v.isEmpty && v.index >= 0).map((v) => {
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
  const [bridgeInput, setBridgeInput] = useState('');
  const [hiddenStale, setHiddenStale] = useState(0);
  const [processRunning, setProcessRunning] = useState(false);
  const [processCount, setProcessCount] = useState(0);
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

  const applyScanResult = (res: {
    instances?: Sv2Instance[];
    bridgeDir?: string;
    hiddenStale?: number;
    processRunning?: boolean;
    processCount?: number;
  }) => {
    const list = res.instances ?? [];
    setInstances(list);
    setBridgeDir(res.bridgeDir || '');
    setBridgeInput(res.bridgeDir || '');
    setHiddenStale(res.hiddenStale ?? 0);
    setProcessRunning(Boolean(res.processRunning));
    setProcessCount(res.processCount ?? 0);
    const first = list.find((x) => x.online) ?? list[0];
    if (first && (!selectedId || !list.some((x) => x.instanceId === selectedId))) {
      setSelectedId(first.instanceId);
      setFileGuardKey((first.projectFile || '').split(/[/\\]/).pop() || '');
    }
  };

  const scan = async () => {
    setErr('');
    try {
      const res = await api.sv2Instances();
      applyScanResult(res);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  const updateBridgeDir = async () => {
    setErr('');
    try {
      const res = await api.sv2SetBridgeDir(bridgeInput.trim());
      applyScanResult(res);
      showToast('已更新 SV2 桥梁目录并重新扫描', 'success');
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
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
          <span style={{ fontSize: 11, color: 'var(--text-muted)', fontFamily: 'var(--font-mono)', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            Bridge: {bridgeDir || '未检测到'}
            {hiddenStale > 0 ? `（已折叠 ${hiddenStale} 条历史离线心跳）` : ''}
          </span>
          <button className="btn btn-sm btn-ghost-border" onClick={() => void scan()}>
            <RefreshCw size={11} /> 扫描在线实例
          </button>
        </div>
        {isWailsDesktop() && (
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <input
              value={bridgeInput}
              onChange={(e) => setBridgeInput(e.target.value)}
              placeholder="默认 %USERPROFILE%\.sv2-bridge"
              style={{ flex: 1, fontSize: 11, fontFamily: 'var(--font-mono)' }}
            />
            <button className="btn btn-sm btn-ghost-border" onClick={() => void updateBridgeDir()}>
              应用目录
            </button>
          </div>
        )}
      </div>

      {instances.length === 0 ? (
        <div style={{ padding: 12, borderRadius: 7, background: 'var(--bg-panel-alt)', fontSize: 12, color: 'var(--text-muted)' }}>
          {processRunning ? (
            <>
              已检测到 <strong>{processCount}</strong> 个 <code>Synthesizer V Studio 2</code> 进程正在运行，但未收到桥梁心跳。请在 SV2 菜单「脚本 → SV2 Realtime Bridge」开启监听并确保心跳目录与上方一致。
            </>
          ) : (
            <>当前未发现在线 SV2 实例。如需离线交付，请使用「导出 → Synthesizer V 2 (.svp)」。</>
          )}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 220, overflowY: 'auto' }}>
          {instances.map((ins) => (
            <div
              key={ins.instanceId}
              onClick={() => {
                setSelectedId(ins.instanceId);
                setFileGuardKey((ins.projectFile || '').split(/[/\\]/).pop() || '');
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
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontWeight: 700, fontSize: 12, gap: 6 }}>
                <span>
                  {ins.label || ins.instanceId}
                  {ins.hostVersion ? <span style={{ fontWeight: 400, fontSize: 10.5, color: 'var(--text-muted)', marginLeft: 6 }}>SV2 {ins.hostVersion}</span> : null}
                </span>
                <span style={{ display: 'flex', gap: 4 }}>
                  {ins.online && !ins.allowEval && <span className="badge badge-warn">未启用 allow_eval</span>}
                  <span className={`badge ${ins.online ? 'badge-success' : 'badge-danger'}`}>
                    {ins.online ? 'ONLINE' : (ins.enabled === false ? 'PAUSED' : 'OFFLINE')}
                  </span>
                </span>
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', fontFamily: 'var(--font-mono)', wordBreak: 'break-all' }}>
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
  const ast = useStudioStore((s) => s.ast);
  const applyToolResult = useStudioStore((s) => s.applyToolResult);
  const showToast = useStudioStore((s) => s.showToast);
  const groups = ast?.groups ?? [];
  const [group, setGroup] = useState(1);
  const [meter, setMeter] = useState('3/4');
  const [busy, setBusy] = useState(false);

  const apply = async () => {
    const trimmed = meter.trim();
    const mm = /^(\d+)\/(\d+)$/.exec(trimmed);
    if (!mm) {
      showToast('拍号格式应为 分子/分母（如 3/4、7/8）', 'warn');
      return;
    }
    const meterErr = validateMeterPair(Number(mm[1]), Number(mm[2]));
    if (meterErr) {
      showToast(meterErr, 'warn');
      return;
    }
    setBusy(true);
    try {
      // tympTools remeter <file> <group_1based> <num/den>
      const res = await api.runTool(content, 'remeter', [String(group), trimmed]);
      applyToolResult(res.content, res.ast, `重排第 ${group} 组拍号 → ${trimmed}`);
      showToast(res.log || `已重排 Group #${group} 为 ${trimmed}`, 'success');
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
      width={430}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn btn-primary" onClick={() => void apply()} disabled={busy || groups.length === 0}>
            {busy ? '处理中…' : '执行并压入 Undo'}
          </button>
        </>
      }
    >
      {groups.length === 0 ? (
        <div style={{ fontSize: 12, color: 'var(--warn)' }}>
          当前文件尚无任何乐谱组，请先通过「+ 组/声部 → 追加新段落组」创建首组。
        </div>
      ) : (
        <div className="grid-2">
          <div className="field">
            <label>目标段落组 (1-based)</label>
            <select value={group} onChange={(e) => setGroup(+e.target.value || 1)}>
              {groups.map((g, i) => (
                <option key={g.index} value={i + 1}>
                  Group #{i + 1} (L{g.headLine}–L{g.tailLine})
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>目标拍号</label>
            <select value={meter} onChange={(e) => setMeter(e.target.value)}>
              {['4/4', '3/4', '2/4', '6/8', '2/2', '3/8', '9/8', '5/4', '7/8'].map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
          </div>
        </div>
      )}
    </ModalShell>
  );
};

const AddTrackModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const content = useStudioStore((s) => s.content);
  const ast = useStudioStore((s) => s.ast);
  const caret = useStudioStore((s) => s.caret);
  const instruments = useStudioStore((s) => s.instruments);
  const applyToolResult = useStudioStore((s) => s.applyToolResult);
  const showToast = useStudioStore((s) => s.showToast);

  const groups = ast?.groups ?? [];
  const defaultGroupIdx = useMemo(() => {
    const found = groups.findIndex((g) => caret.line >= g.headLine && caret.line <= g.tailLine);
    return found >= 0 ? found : 0;
  }, [groups, caret.line]);

  const [subcmd, setSubcmd] = useState<'add-group' | 'add-accomp' | 'add-harmony'>(
    groups.length === 0 ? 'add-group' : 'add-group'
  );
  const [groupIdx, setGroupIdx] = useState(defaultGroupIdx);
  const [atLine, setAtLine] = useState(1);
  const [instId, setInstId] = useState('STR');
  const [instName, setInstName] = useState('String Ensemble 1');
  const [octave, setOctave] = useState(4);
  const [isMelody, setIsMelody] = useState(false);
  // add-group options
  const [grpMeter, setGrpMeter] = useState('');
  const [grpHarm, setGrpHarm] = useState('');
  const [grpAccomp, setGrpAccomp] = useState('');
  const [busy, setBusy] = useState(false);

  // Auto-compute sensible insertion line whenever target group or subcmd changes
  useEffect(() => {
    const g = groups[groupIdx];
    const lineCount = content ? content.split('\n').length : 1;
    if (!g) {
      setAtLine(Math.max(1, lineCount));
      return;
    }
    if (subcmd === 'add-accomp') {
      setAtLine(g.tailLine > 0 ? g.tailLine : lineCount);
    } else if (subcmd === 'add-harmony') {
      setAtLine(g.accompSplitLine > 0 ? g.accompSplitLine : (g.tailLine > 0 ? g.tailLine : lineCount));
    }
  }, [subcmd, groupIdx, groups, content]);

  const apply = async () => {
    setBusy(true);
    try {
      let args: string[] = [];
      if (subcmd === 'add-group') {
        if (grpMeter) args.push('-t', grpMeter);
        if (grpHarm !== '') args.push('-harm', String(Math.max(0, parseInt(grpHarm, 10) || 0)));
        if (grpAccomp !== '') args.push('-accomp', String(Math.max(0, parseInt(grpAccomp, 10) || 0)));
      } else if (subcmd === 'add-accomp') {
        // tympTools add-accomp <file> <at_line_1based> [-id ID] [-name Name] [-oct N]
        args = [
          String(Math.max(1, atLine)),
          '-id', instId.trim() || 'INST',
          '-name', instName.trim() || instId.trim() || 'Instrument',
          '-oct', String(octave),
        ];
      } else {
        // tympTools add-harmony <file> <at_line_1based> [-melody] [-oct N]
        args = [String(Math.max(1, atLine))];
        if (isMelody) args.push('-melody');
        args.push('-oct', String(octave));
      }

      const res = await api.runTool(content, subcmd, args);
      let nextCaret = caret;
      let expandG: number | undefined;

      if (subcmd === 'add-group' && res.ast.groups?.length) {
        const lastG = res.ast.groups[res.ast.groups.length - 1];
        expandG = lastG.index;
        const gVoices = (res.ast.voices ?? []).filter((v) => v.groupIdx === lastG.index).sort((a, b) => a.line - b.line);
        const mel = gVoices.find((v) => v.isMelody) ?? gVoices[0];
        nextCaret = { line: mel ? mel.line : lastG.headLine, col: 0 };
      } else if (subcmd === 'add-accomp' || subcmd === 'add-harmony') {
        // 3-row slot inserts blank, voiceLine, blank/lyrics -> voice sits at atLine + 1
        expandG = groups[groupIdx]?.index;
        nextCaret = { line: atLine + 1, col: 0 };
      }

      applyToolResult(res.content, res.ast, `tympTools ${subcmd}`, nextCaret, expandG);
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
      title="新增段落组 / 声部（tympTools · 自动重编号 @lN）"
      width={500}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button
            className="btn btn-primary"
            onClick={() => void apply()}
            disabled={busy || (subcmd !== 'add-group' && groups.length === 0)}
          >
            {busy ? '处理中…' : '插入并压入 Undo'}
          </button>
        </>
      }
    >
      <div className="field">
        <label>操作类型</label>
        <select value={subcmd} onChange={(e) => setSubcmd(e.target.value as typeof subcmd)}>
          <option value="add-group">追加新段落组 / 音组 (add-group · 含主唱/和声/伴奏)</option>
          <option value="add-harmony">新增和声 / 主唱旋律声部 (add-harmony)</option>
          <option value="add-accomp">新增伴奏声部 (add-accomp)</option>
        </select>
      </div>

      {subcmd === 'add-group' && (
        <>
          <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
            在文件末尾追加一个新的完整乐谱组（留空则自动继承上一组的拍号、列宽、和声数与伴奏乐器）。
          </div>
          <div className="grid-3">
            <div className="field">
              <label>拍号（留空继承）</label>
              <select value={grpMeter} onChange={(e) => setGrpMeter(e.target.value)}>
                <option value="">自动继承</option>
                {['4/4', '3/4', '2/4', '6/8', '2/2', '3/8', '9/8', '5/4', '7/8'].map((m) => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>和声轨数（留空继承）</label>
              <input type="number" min={0} max={8} placeholder="自动" value={grpHarm} onChange={(e) => setGrpHarm(e.target.value)} />
            </div>
            <div className="field">
              <label>伴奏轨数（留空继承）</label>
              <input type="number" min={0} max={16} placeholder="自动" value={grpAccomp} onChange={(e) => setGrpAccomp(e.target.value)} />
            </div>
          </div>
        </>
      )}

      {subcmd !== 'add-group' && groups.length === 0 && (
        <div style={{ fontSize: 12, color: 'var(--warn)' }}>
          当前文件还没有乐谱组，请先选择「追加新段落组 (add-group)」。
        </div>
      )}

      {subcmd !== 'add-group' && groups.length > 0 && (
        <div className="grid-2">
          <div className="field">
            <label>插入到段落组</label>
            <select value={groupIdx} onChange={(e) => setGroupIdx(+e.target.value || 0)}>
              {groups.map((g, i) => (
                <option key={g.index} value={i}>
                  Group #{i + 1} (L{g.headLine}–L{g.tailLine})
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>插入物理行号 (1-based)</label>
            <input type="number" min={1} value={atLine} onChange={(e) => setAtLine(Math.max(1, +e.target.value || 1))} />
          </div>
        </div>
      )}

      {subcmd === 'add-harmony' && groups.length > 0 && (
        <div className="grid-2" style={{ alignItems: 'end' }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, paddingBottom: 7 }}>
            <input type="checkbox" checked={isMelody} onChange={(e) => setIsMelody(e.target.checked)} />
            作为主唱 / 旋律行 (<code>-melody</code>)
          </label>
          <div className="field">
            <label>基准八度 (&gt;N)</label>
            <input type="number" min={1} max={7} value={octave} onChange={(e) => setOctave(+e.target.value || 4)} />
          </div>
        </div>
      )}

      {subcmd === 'add-accomp' && groups.length > 0 && (
        <>
          {instruments?.prototypes && instruments.prototypes.length > 0 && (
            <div className="field">
              <label>快速选择乐器原型（来自 instruments.h）</label>
              <select
                value=""
                onChange={(e) => {
                  const p = instruments.prototypes.find((x) => x.id === e.target.value);
                  if (p) {
                    setInstId(p.id);
                    setInstName(p.name);
                    setOctave(p.clef === 'F' ? 3 : 4);
                  }
                }}
              >
                <option value="">-- 点击套用预设乐器 --</option>
                {instruments.prototypes.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.id} · {p.chinese} ({p.name})
                  </option>
                ))}
              </select>
            </div>
          )}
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
              <label>基准八度 (&gt;N)</label>
              <input type="number" min={1} max={7} value={octave} onChange={(e) => setOctave(+e.target.value || 4)} />
            </div>
          </div>
        </>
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
  const aiSource = useStudioStore((s) => s.aiSource);
  const refreshAuth = useStudioStore((s) => s.refreshAuth);
  const refreshCloudAiStatus = useStudioStore((s) => s.refreshCloudAiStatus);
  const showToast = useStudioStore((s) => s.showToast);
  const isDesktopCloud = isWailsDesktop() && aiSource === 'cloud';

  const submit = async () => {
    setBusy(true);
    setErr('');
    try {
      if (isDesktopCloud) {
        await desktopCloud.aiElevate(secret, ttl);
        await refreshCloudAiStatus(true);
      } else {
        await api.aiElevate(secret, ttl);
        await refreshAuth();
      }
      useStudioStore.setState({ permissionMode: 'host-unrestricted' });
      showToast(`已开启${isDesktopCloud ? '云端 ' : ''}AI 全权限无限制模式 (${ttl} 分钟)`, 'warn');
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
const CommandPalette: React.FC<{ onClose: () => void; onPickImport?: () => void }> = ({ onClose, onPickImport }) => {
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
      ...(isWailsDesktop()
        ? [
            { label: '直接打开本地任意 .tymp 文件（原地编辑）', kbd: 'Ctrl+O', run: () => void st.openExternalTympDesktop() },
            { label: '另存为本地 .tymp 文件...', kbd: 'Ctrl+Shift+S', run: () => void st.saveAsExternalTympDesktop() },
            { label: '切换桌面工作区文件夹', kbd: '', run: () => void st.switchWorkspaceDesktop() },
          ]
        : []),
      { label: '导出中心 (C99 .svp / MusicXML / PDF / 简谱 / MIDI / 端侧 WAV)', kbd: '', run: () => st.setModal('export') },
      ...(onPickImport
        ? [{ label: '导入乐谱 / Synthesizer V 工程 (.svp / MusicXML / MID / MSCZ)', kbd: '', run: () => onPickImport() }]
        : []),
      { label: '原子移调 / 小节批量复制插删', kbd: 'Ctrl+Shift+T', run: () => st.setModal('transpose') },
      { label: '乐谱查找（歌词 / 和弦 / 记号 / 音符）', kbd: 'Ctrl+F', run: () => st.setFindBarMode('find') },
      { label: '乐谱查找并替换', kbd: 'Ctrl+H', run: () => st.setFindBarMode('replace') },
      { label: '跳转到指定小节', kbd: 'Ctrl+G', run: () => st.setFindBarMode('goto') },
      { label: '切换虚拟琴键 / WebMIDI 步进录入', kbd: '', run: () => st.toggleVirtualPiano() },
      { label: `粤语 0243 协音/倒字实时检查：${st.cantoneseToneLint ? '开 → 关' : '关 → 开'}`, kbd: '', run: () => st.toggleCantoneseToneLint() },
      { label: '历史快照可视化时间线与差异对比', kbd: '', run: () => st.setModal('snapshots') },
      { label: '推送主唱至 Synthesizer V 2 (SV2 Bridge)', kbd: '', run: () => st.setModal('sv2-push') },
      { label: '开源歌声合成试听与声库管理 (DiffSinger / 离线共振峰)', kbd: '', run: () => st.setModal('vocal-synth') },
      { label: '编曲工具箱：提取主唱 / 和声 / 分轨 (DSP & ONNX)', kbd: '', run: () => st.openArrangingTools('stems') },
      { label: '编曲工具箱：人声 / 钢琴音频转 .tymp 音符组', kbd: '', run: () => st.openArrangingTools('transcribe') },
      { label: '编曲工具箱：拍号 / 曲速 / 调号自动识别 & 手动敲击测速', kbd: '', run: () => st.openArrangingTools('tempo') },
      { label: '编曲工具箱：实时麦克风调音器 / Delay 换算 / 和弦进行生成', kbd: '', run: () => st.openArrangingTools('utilities') },
      { label: '新建 .tymp 乐谱向导', kbd: '', run: () => st.setModal('new-score') },
      { label: '新增声部 / 段落 (tympTools)', kbd: '', run: () => st.setModal('add-track') },
      { label: '重排拍号与标尺 (tympTools remeter)', kbd: '', run: () => st.setModal('remeter') },
      { label: '补全 / 对齐节拍指示 (#timestamp:)', kbd: '', run: () => void st.syncTimestampRulersNow() },
      { label: 'AI: 自带 API Key 多模型配置 (BYOK: DeepSeek/OpenAI/Gemini/Claude/Ollama)', kbd: '', run: () => st.setModal('byok-ai') },
      { label: 'AI: 新建空白会话（开启全新上下文）', kbd: '', run: () => { st.setRightTab('ai'); st.createNewAiSession(); } },
      { label: 'AI: 清空当前会话并重置上下文', kbd: '', run: () => { st.setRightTab('ai'); st.clearCurrentAiSession(); } },
      {
        label: '空格、退格与自动保存设置',
        kbd: '',
        run: () => st.setModal('settings'),
      },
      { label: '打开混音台 Mixer', kbd: '', run: () => st.setBottomTab('mixer') },
      { label: '打开简谱矢量预览', kbd: '', run: () => st.setBottomTab('jianpu') },
      { label: '打开诊断面板 Problems', kbd: '', run: () => st.setBottomTab('problems') },
      { label: '切换日间 / 夜间模式', kbd: '', run: () => st.toggleTheme() },
      { label: '外观主题：选择配色与日间模式（6 套主题）', kbd: '', run: () => st.setModal('theme') },
      { label: '外观主题：跟随系统深浅色', kbd: '', run: () => st.setThemeMode('system') },
      { label: '编辑器设置（删音联动清除附加行与歌词 / 跳拍 / 歌词策略）', kbd: '', run: () => st.setModal('settings') },
      {
        label: `删音联动清除从属附加行与歌词：${st.cascadeDeleteNoteAttachments ? '当前开 → 关' : '当前关 → 开'}`,
        kbd: '',
        run: () => {
          st.toggleCascadeDeleteNoteAttachments();
          st.showToast(`删音联动清除从属附加行与歌词已${!st.cascadeDeleteNoteAttachments ? '开启' : '关闭'}`, 'info');
        },
      },
      { label: '快捷键指南', kbd: '?', run: () => st.setModal('keymap') },
      {
        label: '检查应用更新（默认 Gitee 源 / 自动回退 GitHub）',
        kbd: '',
        run: () => {
          st.setModal('app-update');
          void st.checkAppUpdate({ manual: true, openModalOnUpdate: false });
        },
      },
    ],
    [st]
  );

  const list = actions.filter((a) => !q || a.label.toLowerCase().includes(q.toLowerCase()));

  return (
    <div className="modal-backdrop" onMouseDown={onClose} style={{ alignItems: 'start', paddingTop: '12vh' }}>
      <div className="modal-card" style={{ width: 'min(520px, 94vw)' }} onMouseDown={(e) => e.stopPropagation()}>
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
  const keys = useStudioStore(s => s.gridKeys);
  const rows: [string, string][] = [
    ['左键任意空白格', '虚拟光标直达（不污染文件；键入时按需补空格）'],
    ['Ctrl + 单击 / 拖拽', '离散加选 / 再次点击反选（支持跨行与批量编辑）'],
    ['Shift + 单击 / 拖拽 / 方向键', '从锚点创建单行或跨行矩形块选区（Ctrl+Shift 追加块选）'],
    ['Ctrl + A', '三段渐进全选：当前行 → 当前组 → 当前作品全部展开声部'],
    ['Esc', '优先清空选区；无选区时退出 AUX-INS 模式'],
    ...(Object.keys(keyNames) as EditKey[]).map((k): [string,string] => [keyNames[k], describeKey(keys, k)]),
    ['F5 / Alt+Space / Ctrl+Alt+Space', '播放 / 暂停实时试听'],
    ['~ / - / _', '还原单音 / 降半音 / 延续前音（如 7 %_65）'],
    ['Tab', '跳到下一整拍（4/4 = 四分音符 4 列；3/8·6/8·7/8·9/8·12/8 = 八分音符 2 列）'],
    ['Shift + Tab', '默认跳拍组（二/四/不规则拍 = 2 拍；3n 拍 = 3 拍，不规则小节末自动截齐）'],
    ['|7/8（组头/和弦/组尾/无=机动行）', '中途改拍号（自动更新小节线、标尺徽章、MusicXML 与 .svp）'],
    ['单击歌词条', '从单击位置起直接逐字内联编辑歌词（支持 IME、*l|"..." 行外记号保护）'],
    ['Alt + ← / →', '逐拍左/右移动；Ctrl + ← / → 逐小节移动（配 Shift 扩选）'],
    ['Delete', '清空当前格或选区'],
    ['Insert', '切换 EDIT 记谱模式 ↔ AUX-INS 机动行/歌词插入模式'],
    [". ' * + - ~ (AUX-INS)", '向最近空机动行写入符号（有选区时一键批量施加），满行自动插行并重编号 @lN'],
    ['Backspace / Del (AUX-INS)', '弹出最上方机动符号（支持多选区批量弹出；自动空行自动折叠）'],
    ['" / L / 中文输入法 (AUX-INS)', '在音符正下方弹出单音歌词气泡 LyricPill（EDIT 模式按 Ctrl+L）'],
    ['Alt + ↑ / ↓', '快捷升/降八度（支持多选区批量升降，自动写 \' 或 . 并试听）'],
    ['Ctrl + Space', '呼出智能补全（含 |7/8 拍号、和弦、顺阶、标记模板、吉他指板、@lN）'],
    ['Alt + P (补全窗内)', '即时试听当前高亮和弦'],
    ['Ctrl + C / X / V', '连同联动机动行一起复制/剪切/粘贴（支持多行矩形；Ctrl+Shift+V 仅数字）'],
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

const UnsavedGuardModal: React.FC = () => {
  const unsavedPrompt = useStudioStore((s) => s.unsavedPrompt);
  const resolveUnsavedPrompt = useStudioStore((s) => s.resolveUnsavedPrompt);
  if (!unsavedPrompt) return null;
  const isExit = unsavedPrompt.actionLabel.includes('退出');

  return (
    <ModalShell
      title={<><AlertTriangle size={15} color="var(--warn)" /> {isExit ? '未保存便退出警告' : '未保存的修改'}</>}
      width={440}
      zIndex={1100}
      onClose={() => resolveUnsavedPrompt('cancel')}
      footer={
        <>
          <button className="btn" data-testid="unsaved-cancel" onClick={() => resolveUnsavedPrompt('cancel')}>
            取消
          </button>
          <button
            className="btn btn-ghost-border"
            data-testid="unsaved-discard"
            style={{ color: 'var(--danger)', borderColor: 'var(--danger)' }}
            onClick={() => resolveUnsavedPrompt('discard')}
          >
            {isExit ? '放弃并退出' : '放弃改动'}
          </button>
          <button className="btn btn-primary" data-testid="unsaved-save" onClick={() => resolveUnsavedPrompt('save')}>
            {isExit ? '保存并退出' : '保存并继续'}
          </button>
        </>
      }
    >
      <div style={{ fontSize: 13, lineHeight: 1.6 }} data-testid="unsaved-guard-modal">
        当前乐谱 <code style={{ fontFamily: 'var(--font-mono)' }}>{unsavedPrompt.filePath || '未命名'}</code> 有尚未保存的编辑。
        在执行「<strong>{unsavedPrompt.actionLabel}</strong>」之前，希望如何处理？
      </div>
    </ModalShell>
  );
};

const SaveConflictModal: React.FC = () => {
  const saveConflict = useStudioStore((s) => s.saveConflict);
  const resolveSaveConflict = useStudioStore((s) => s.resolveSaveConflict);
  const draft = useStudioStore(s => s.content);
  const disk = useStudioStore(s => s.savedContent);
  const [busy, setBusy] = useState(false);
  if (!saveConflict) return null;

  const choose = async (choice: 'reload' | 'overwrite' | 'cancel') => {
    setBusy(true);
    try {
      await resolveSaveConflict(choice);
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalShell
      title={<><ShieldAlert size={15} color="var(--danger)" /> 保存版本冲突 (409)</>}
      width={490}
      zIndex={1200}
      onClose={() => !busy && void choose('cancel')}
      footer={
        <>
          <button className="btn" data-testid="conflict-cancel" disabled={busy} onClick={() => void choose('cancel')}>
            取消
          </button>
          <button
            className="btn btn-ghost-border"
            data-testid="conflict-reload"
            disabled={busy}
            onClick={() => void choose('reload')}
          >
            重新加载磁盘版本
          </button>
          <button
            className="btn btn-primary"
            data-testid="conflict-overwrite"
            style={{ background: 'var(--danger)', borderColor: 'var(--danger)' }}
            disabled={busy}
            onClick={() => void choose('overwrite')}
          >
            {busy ? '处理中…' : '强制覆盖磁盘（保留快照）'}
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, fontSize: 12.5, lineHeight: 1.6 }} data-testid="save-conflict-modal">
        <div>
          文件 <code style={{ fontFamily: 'var(--font-mono)' }}>{saveConflict.filePath}</code> 在上次读取后已被其他标签页或外部程序修改。
          为避免静默覆盖他人改动，本次保存已中止。
        </div>
        {saveConflict.reason === 'recovery' && (
          <details><summary>比较恢复草稿与磁盘原谱</summary>
            <strong>本地草稿</strong><pre style={{overflow:'auto',maxHeight:120}}>{draft}</pre>
            <strong>磁盘原谱</strong><pre style={{overflow:'auto',maxHeight:120}}>{disk}</pre>
          </details>
        )}
        {saveConflict.message && (
          <div style={{ color: 'var(--text-secondary)', fontSize: 11.5 }}>{saveConflict.message}</div>
        )}
        {(saveConflict.expectedSha256 || saveConflict.currentSha256) && (
          <div
            style={{
              fontFamily: 'var(--font-mono)',
              fontSize: 11,
              padding: '7px 10px',
              borderRadius: 6,
              background: 'var(--bg-panel-alt)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <div>本地基线 SHA-256: {saveConflict.expectedSha256 ? saveConflict.expectedSha256.slice(0, 16) : '(无)'}</div>
            <div>磁盘当前 SHA-256: {saveConflict.currentSha256 ? saveConflict.currentSha256.slice(0, 16) : '(无)'}</div>
          </div>
        )}
      </div>
    </ModalShell>
  );
};

/* ── 8b. Editor Preferences / Settings Modal ────────────────────────────── */
const EditorSettingsModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const cascadeDelete = useStudioStore((s) => s.cascadeDeleteNoteAttachments);
  const setCascadeDelete = useStudioStore((s) => s.setCascadeDeleteNoteAttachments);
  const typingAudition = useStudioStore((s) => s.typingAudition);
  const toggleTypingAudition = useStudioStore((s) => s.toggleTypingAudition);
  const audioKeepAliveDither = useStudioStore((s) => s.audioKeepAliveDither);
  const setAudioKeepAliveDither = useStudioStore((s) => s.setAudioKeepAliveDither);
  const moveCursorOnStop = useStudioStore((s) => s.moveCursorOnStop);
  const setMoveCursorOnStop = useStudioStore((s) => s.setMoveCursorOnStop);
  const autoSyncTimestamp = useStudioStore((s) => s.autoSyncTimestamp);
  const setAutoSyncTimestamp = useStudioStore((s) => s.setAutoSyncTimestamp);
  const keys = useStudioStore(s => s.gridKeys);
  const setKeys = useStudioStore(s => s.setGridKeys);
  const delay = useStudioStore(s => s.autoSaveSeconds);
  const setDelay = useStudioStore(s => s.setAutoSaveSeconds);
  const shiftTabPreset = useStudioStore((s) => s.shiftTabPreset);
  const setShiftTabPreset = useStudioStore((s) => s.setShiftTabPreset);
  const lyricGapStrategy = useStudioStore((s) => s.lyricGapStrategy);
  const setLyricGapStrategy = useStudioStore((s) => s.setLyricGapStrategy);
  const globalOctaveLock = useStudioStore((s) => s.globalOctaveLock);
  const toggleGlobalOctaveLock = useStudioStore((s) => s.toggleGlobalOctaveLock);
  const showGhostNotes = useStudioStore((s) => s.showGhostNotes);
  const toggleGhostNotes = useStudioStore((s) => s.toggleGhostNotes);
  const appUpdatePrefs = useStudioStore((s) => s.appUpdatePrefs);
  const appUpdateResult = useStudioStore((s) => s.appUpdateResult);
  const setAppUpdatePrefs = useStudioStore((s) => s.setAppUpdatePrefs);
  const checkAppUpdate = useStudioStore((s) => s.checkAppUpdate);
  const setModal = useStudioStore((s) => s.setModal);

  return (
    <ModalShell
      title={<><Settings size={15} color="var(--accent)" /> 编辑器设置</>}
      width={500}
      onClose={onClose}
      footer={
        <button className="btn btn-primary" onClick={onClose}>
          完成
        </button>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }} data-testid="editor-settings-modal">
        <label
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: 10,
            padding: '10px 12px',
            borderRadius: 8,
            background: 'var(--bg-panel-alt)',
            border: '1px solid var(--border-subtle)',
            cursor: 'pointer',
          }}
        >
          <input
            type="checkbox"
            checked={cascadeDelete}
            onChange={(e) => setCascadeDelete(e.target.checked)}
            data-testid="setting-cascade-delete"
            style={{ marginTop: 3 }}
          />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
            <span style={{ fontWeight: 600, fontSize: 13 }}>
              删除音符时联动删除从属的附加行符号与歌词
            </span>
            <span style={{ fontSize: 11.5, color: 'var(--text-muted)', lineHeight: 1.5 }}>
              默认开启。按 Backspace / Delete / Shift+Backspace 删除直写音符时，同步移除该音符正上/正下方的裸八度/变音符（<code>. &apos; * + - ~</code>）以及对应的歌词音节；<strong>自动保留</strong>速度（<code>|vb</code>）、力度（<code>|sN</code>/<code>|mf</code>）、换拍（<code>|7/8</code>）、固定变音（<code>|@[...]</code>）等非单音从属记号。
            </span>
          </div>
        </label>

        <div className="field">
          <label>自动保存原谱</label>
          <select value={delay} data-testid="setting-autosave" onChange={e => setDelay(Number(e.target.value))}>
            {[0,1,3,5,10,30].map(d => <option key={d} value={d}>{d ? '停笔 ' + d + ' 秒后保存' : '关闭'}</option>)}
          </select>
        </div>
        <div className="grid-2">
          {(Object.keys(keyNames) as EditKey[]).map(k => (
            <label key={k} className="field">{keyNames[k]}
              <select value={keys[k]} data-testid={'setting-' + k} onChange={e => setKeys({ ...keys, [k]: e.target.value })}>
                {Object.entries(keyLabels(k)).map(([value,label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
          ))}
          <label className="field">插删列联动范围
            <select value={keys.scope} onChange={e => setKeys({ ...keys, scope: e.target.value as GridKeys['scope'] })}>
              {Object.entries(scopes).map(([value,label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <button type="button" className="btn" onClick={() => setKeys({ ...defaults })}>恢复默认键位</button>
        </div>
        <label><input type="checkbox" checked={keys.smart} onChange={e => setKeys({ ...keys, smart: e.target.checked })}/> 普通退格智能空拍回退</label>
        <label><input type="checkbox" checked={keys.confirm} onChange={e => setKeys({ ...keys, confirm: e.target.checked })}/> 整组删列影响其他声部时确认</label>
        <small>F5 / Alt+Space 播放或暂停。系统占用 Alt+Space 时可用 F5。</small>
        <div className="grid-2">
          <div className="field">
            <label>Shift+Tab 跳拍预设</label>
            <select
              value={shiftTabPreset}
              onChange={(e) => setShiftTabPreset(e.target.value as typeof shiftTabPreset)}
            >
              <option value="beat-group">跳拍组（2/3 拍）</option>
              <option value="half-beat">跳半拍</option>
              <option value="back-tab">退一整拍</option>
            </select>
          </div>
          <div className="field">
            <label>前置空音填词策略</label>
            <select
              value={lyricGapStrategy}
              onChange={(e) => setLyricGapStrategy(e.target.value as typeof lyricGapStrategy)}
            >
              <option value="draft-sidecar">暂存稀疏草稿层（不污染源码）</option>
              <option value="extend-dash">自动补前置 &apos;-&apos; 延音占位</option>
            </select>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 12.5 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={moveCursorOnStop}
              onChange={(e) => setMoveCursorOnStop(e.target.checked)}
              data-testid="setting-move-cursor-on-stop"
            />
            <span>停止播放时将播放光标与编辑光标移至停止位置（再次点停止归零）</span>
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={audioKeepAliveDither}
              onChange={(e) => setAudioKeepAliveDither(e.target.checked)}
              data-testid="setting-audio-keep-alive"
            />
            <span>纯静默区间注入极微弱保活抖动（-87 dB，防止声卡/蓝牙休眠丢音）</span>
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={autoSyncTimestamp}
              onChange={(e) => setAutoSyncTimestamp(e.target.checked)}
              data-testid="setting-auto-sync-timestamp"
            />
            <span>自动补全并按中途换拍同步节拍指示（<code>#timestamp:</code>，仅原地更新不偏移行号）</span>
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
            <input type="checkbox" checked={typingAudition} onChange={toggleTypingAudition} />
            <span>键入与修饰音符时即时发声试听</span>
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
            <input type="checkbox" checked={globalOctaveLock} onChange={toggleGlobalOctaveLock} />
            <span>全局统一八度标尺（所有声部共享相同纵轴刻度）</span>
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
            <input type="checkbox" checked={showGhostNotes} onChange={toggleGhostNotes} />
            <span>显示标记与 <code>@lN</code> 展开的半透明虚影音符</span>
          </label>
        </div>

        <div
          style={{
            padding: '10px 12px',
            borderRadius: 8,
            background: 'var(--bg-panel-alt)',
            border: '1px solid var(--border-subtle)',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <span style={{ fontWeight: 600, fontSize: 12.5 }}>应用版本与自动更新</span>
            <button
              type="button"
              className="btn btn-sm btn-ghost-border"
              data-testid="settings-check-update-btn"
              onClick={() => {
                setModal('app-update');
                void checkAppUpdate({ manual: true, openModalOnUpdate: false });
              }}
            >
              <RefreshCw size={11} />
              {appUpdateResult?.status === 'update-available'
                ? `发现 v${appUpdateResult.latestVersion}`
                : '检查更新'}
            </button>
          </div>
          <div className="grid-2" style={{ gap: 8, alignItems: 'center' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={appUpdatePrefs.autoCheckOnLaunch}
                onChange={(e) => setAppUpdatePrefs({ autoCheckOnLaunch: e.target.checked })}
              />
              <span>启动时自动检查更新</span>
            </label>
            <select
              value={appUpdatePrefs.sourcePolicy}
              onChange={(e) =>
                setAppUpdatePrefs({
                  sourcePolicy: e.target.value as
                    | 'server-first'
                    | 'server-only'
                    | 'gitee-first'
                    | 'gitee-only'
                    | 'github-only',
                })
              }
              style={{ fontSize: 12 }}
            >
              <option value="server-first">默认官方服务器（回退 Gitee / GitHub）</option>
              <option value="server-only">仅官方服务器</option>
              <option value="gitee-first">Gitee 优先（回退 GitHub）</option>
              <option value="gitee-only">仅 Gitee 源</option>
              <option value="github-only">仅 GitHub 源</option>
            </select>
          </div>
        </div>

        <div
          style={{
            fontSize: 11.5,
            color: 'var(--text-muted)',
            padding: '8px 10px',
            borderRadius: 6,
            border: '1px dashed var(--border-subtle)',
            lineHeight: 1.55,
          }}
        >
          提示：EDIT 模式下输入八度/变音后缀会始终优先写入附加行（满时按需新增下附加行或追加上附加行，不再溢写至音符右侧）；单个音符最长延音上限为 2 个完整小节。
        </div>
      </div>
    </ModalShell>
  );
};

const PlanArtifactModal: React.FC = () => {
  const activeArtifact = useStudioStore((s) => s.activeArtifact);
  const aiArtifacts = useStudioStore((s) => s.aiArtifacts);
  const activeTurnId = useStudioStore((s) => s.activeTurnId);
  const openAiArtifact = useStudioStore((s) => s.openAiArtifact);
  const closeAiArtifact = useStudioStore((s) => s.closeAiArtifact);
  const openAiArtifactExternal = useStudioStore((s) => s.openAiArtifactExternal);
  const executeAiPlan = useStudioStore((s) => s.executeAiPlan);
  const showToast = useStudioStore((s) => s.showToast);

  if (!activeArtifact) return null;
  const { info, content, loading, error, source } = activeArtifact;
  const isDesktop = isWailsDesktop();
  const canOpenExternal = isDesktop && source !== 'cloud';

  const handleCopy = async () => {
    if (!content) return;
    try {
      await navigator.clipboard.writeText(content);
      showToast('已复制方案全文到剪贴板', 'success');
    } catch {
      showToast('复制失败，请手动选中复制', 'warn');
    }
  };

  return (
    <ModalShell
      title={
        <>
          <FileText size={15} color="var(--accent)" />
          <span>{info.title || info.name}</span>
          <span className="badge badge-accent">{info.kind === 'plan' ? 'PLAN' : 'DOC'}</span>
          {isDesktop && (
            <span className={`badge ${source === 'cloud' ? 'badge-accent' : 'badge-info'}`}>
              {source === 'cloud' ? '云端' : '本机'}
            </span>
          )}
        </>
      }
      width={780}
      zIndex={1050}
      onClose={closeAiArtifact}
      footer={
        <>
          <button
            type="button"
            className="btn btn-ghost-border"
            disabled={loading || !content}
            onClick={() => void handleCopy()}
          >
            <Copy size={13} /> 复制方案
          </button>
          {canOpenExternal && (
            <button
              type="button"
              className="btn btn-ghost-border"
              data-testid="plan-open-external"
              disabled={loading}
              onClick={() => void openAiArtifactExternal(info.id)}
            >
              <ExternalLink size={13} /> 外部打开
            </button>
          )}
          <div style={{ flex: 1 }} />
          <button type="button" className="btn" onClick={closeAiArtifact}>
            关闭
          </button>
          <button
            type="button"
            className="btn btn-primary"
            data-testid="plan-execute-btn"
            disabled={loading || Boolean(error) || Boolean(activeTurnId)}
            onClick={() => void executeAiPlan(info)}
          >
            <Play size={12} /> 按此方案执行（审批确认）
          </button>
        </>
      }
    >
      <div
        data-testid="plan-artifact-modal"
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
          maxHeight: '66vh',
          overflowY: 'auto',
          paddingRight: 4,
        }}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            fontSize: 11,
            color: 'var(--text-muted)',
            fontFamily: 'var(--font-mono)',
            paddingBottom: 6,
            borderBottom: '1px solid var(--border-subtle)',
          }}
        >
          <span>{info.name}</span>
          <span>
            {Math.max(1, Math.round((info.sizeBytes || content.length) / 1024))} KB
            {info.updatedAt ? ` · ${info.updatedAt.replace('T', ' ').slice(0, 19)}` : ''}
          </span>
        </div>

        {loading ? (
          <div style={{ padding: '24px 0', textAlign: 'center', color: 'var(--text-muted)', fontSize: 12.5 }}>
            正在安全读取方案文档…
          </div>
        ) : error ? (
          <div
            style={{
              padding: 12,
              borderRadius: 8,
              background: 'var(--danger-soft)',
              border: '1px solid var(--danger)',
              color: 'var(--danger)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              fontSize: 12.5,
            }}
          >
            <span>读取失败：{error}</span>
            <button type="button" className="btn btn-sm btn-ghost-border" onClick={() => void openAiArtifact(info)}>
              <RefreshCw size={11} /> 重试
            </button>
          </div>
        ) : (
          <MarkdownView
            text={content}
            artifacts={aiArtifacts}
            onOpenArtifact={(art) => void openAiArtifact(art)}
          />
        )}
      </div>
    </ModalShell>
  );
};

export const StudioModals: React.FC<{ onPickImport?: () => void }> = ({ onPickImport }) => {
  const modal = useStudioStore((s) => s.modal);
  const arrangingToolsTab = useStudioStore((s) => s.arrangingToolsTab);
  const setModal = useStudioStore((s) => s.setModal);
  const unsavedPrompt = useStudioStore((s) => s.unsavedPrompt);
  const saveConflict = useStudioStore((s) => s.saveConflict);
  const activeArtifact = useStudioStore((s) => s.activeArtifact);
  const close = () => setModal(null);

  return (
    <>
      {modal === 'new-score' && <NewScoreModal onClose={close} />}
      {modal === 'export' && <ExportModal onClose={close} />}
      {modal === 'sv2-push' && <Sv2PushModal onClose={close} />}
      {modal === 'remeter' && <RemeterModal onClose={close} />}
      {modal === 'add-track' && <AddTrackModal onClose={close} />}
      {modal === 'elevate' && <ElevateModal onClose={close} />}
      {modal === 'palette' && <CommandPalette onClose={close} onPickImport={onPickImport} />}
      {modal === 'keymap' && <KeymapHelpModal onClose={close} />}
      {modal === 'settings' && <EditorSettingsModal onClose={close} />}
      {modal === 'server-pair' && <ServerPairModal onClose={close} />}
      {modal === 'desktop-cloud' && <DesktopCloudSyncModal onClose={close} />}
      {modal === 'theme' && <ThemeModal onClose={close} />}
      {modal === 'app-update' && <AppUpdateModal onClose={close} />}
      {modal === 'vocal-synth' && <VocalSynthModal onClose={close} />}
      {modal === 'snapshots' && (
        <Suspense fallback={null}>
          <LazySnapshotHistoryModal onClose={close} />
        </Suspense>
      )}
      {modal === 'transpose' && (
        <Suspense fallback={null}>
          <LazyTransposeModal onClose={close} />
        </Suspense>
      )}
      {modal === 'byok-ai' && (
        <Suspense fallback={null}>
          <LazyByokAiModal onClose={close} />
        </Suspense>
      )}
      {modal === 'arranging-tools' && (
        <Suspense fallback={null}>
          <LazyArrangingToolsModal initialTab={arrangingToolsTab} onClose={close} />
        </Suspense>
      )}
      {activeArtifact && <PlanArtifactModal />}
      {unsavedPrompt && <UnsavedGuardModal />}
      {saveConflict && <SaveConflictModal />}
    </>
  );
};
