import React, { useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpFromLine,
  Cloud,
  CloudOff,
  Eye,
  EyeOff,
  FolderOpen,
  KeyRound,
  Lock,
  LogOut,
  RefreshCw,
  Shield,
  Trash2,
  User,
  X,
} from 'lucide-react';
import { desktopCloud, type ApiError } from '../api/client';
import { DEFAULT_SERVER_URL } from '../api/serverProfiles';
import type { DesktopCloudManifest, DesktopCloudPingResult, DesktopCloudStatus } from '../api/types';
import { useStudioStore } from '../store/studioStore';

export const DesktopCloudSyncModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const showToast = useStudioStore((s) => s.showToast);
  const filePath = useStudioStore((s) => s.filePath);
  const fileIsExternal = useStudioStore((s) => s.fileIsExternal);
  const dirty = useStudioStore((s) => s.dirty);
  const guardUnsavedChanges = useStudioStore((s) => s.guardUnsavedChanges);
  const refreshFiles = useStudioStore((s) => s.refreshFiles);
  const openFile = useStudioStore((s) => s.openFile);
  const switchWorkspaceDesktop = useStudioStore((s) => s.switchWorkspaceDesktop);

  const [status, setStatus] = useState<DesktopCloudStatus | null>(null);
  const [serverUrl, setServerUrl] = useState(DEFAULT_SERVER_URL);
  const [pingRes, setPingRes] = useState<DesktopCloudPingResult | null>(null);
  const [pinging, setPinging] = useState(false);

  // Auth form
  const [tab, setTab] = useState<'login' | 'register' | 'secret'>('login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [passwordDirty, setPasswordDirty] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [confirmPassword, setConfirmPassword] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [secret, setSecret] = useState('');
  const [staticToken, setStaticToken] = useState(false);
  const [rememberMe, setRememberMe] = useState(true);
  const [rememberPassword, setRememberPassword] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);
  const [authErr, setAuthErr] = useState('');

  // Connected actions
  const [syncBusy, setSyncBusy] = useState(false);
  const [fileBusy, setFileBusy] = useState('');
  const [showInviteBox, setShowInviteBox] = useState(false);
  const [inlineInvite, setInlineInvite] = useState('');
  const [inlineInviteBusy, setInlineInviteBusy] = useState(false);
  const [showRemote, setShowRemote] = useState(false);
  const [remoteMan, setRemoteMan] = useState<DesktopCloudManifest | null>(null);
  const [remoteLoading, setRemoteLoading] = useState(false);

  useEffect(() => {
    let alive = true;
    const applyStatus = (st: DesktopCloudStatus, initial = false) => {
      if (!alive) return;
      setStatus(st);
      if (initial) {
        if (st.serverUrl) setServerUrl(st.serverUrl);
        if (st.savedUsername) setUsername((prev) => prev || st.savedUsername || '');
        if (typeof st.rememberMe === 'boolean') setRememberMe(st.rememberMe);
        if (typeof st.rememberPassword === 'boolean') setRememberPassword(st.rememberPassword);
      } else if (st.savedUsername && !st.connected) {
        setUsername((prev) => prev || st.savedUsername || '');
      }
    };
    void desktopCloud
      .status()
      .then((st) => {
        applyStatus(st, true);
        if (alive && st.connected) {
          void desktopCloud.verify().then((verified) => applyStatus(verified, false)).catch(() => {});
        }
      })
      .catch((e) => {
        if (alive) showToast(`读取云同步状态失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
      });
    const unsub = desktopCloud.onChange((st) => {
      applyStatus(st, false);
    });
    return () => {
      alive = false;
      unsub();
    };
  }, [showToast]);

  const canUseSavedPassword = Boolean(
    tab === 'login' &&
      status?.hasSavedPassword &&
      !passwordDirty &&
      !password &&
      status.savedUsername &&
      username.trim().toLowerCase() === status.savedUsername.toLowerCase() &&
      (serverUrl.trim() || DEFAULT_SERVER_URL).replace(/\/+$/, '').toLowerCase() ===
        (status.serverUrl || DEFAULT_SERVER_URL).replace(/\/+$/, '').toLowerCase()
  );

  const handleClearSavedPassword = async () => {
    try {
      const st = await desktopCloud.clearSavedPassword();
      setStatus(st);
      setRememberPassword(false);
      setPassword('');
      setPasswordDirty(false);
      showToast('已清除本机 DPAPI 保存的云端密码', 'info');
    } catch (e) {
      showToast(`清除失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
    }
  };

  const handlePing = async () => {
    setPinging(true);
    setPingRes(null);
    try {
      const r = await desktopCloud.ping(serverUrl.trim() || DEFAULT_SERVER_URL);
      setPingRes(r);
    } catch (e) {
      setPingRes({
        ok: false,
        latencyMs: 0,
        authEnabled: false,
        authenticated: false,
        accountsEnabled: false,
        allowRegister: false,
        error: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setPinging(false);
    }
  };

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthErr('');
    const target = serverUrl.trim() || DEFAULT_SERVER_URL;

    if (tab === 'secret') {
      if (!secret.trim()) {
        setAuthErr('请输入管理员密码或静态 API Token');
        return;
      }
      setAuthBusy(true);
      try {
        const st = await desktopCloud.loginSecret(target, secret.trim(), staticToken, { rememberMe });
        setStatus(st);
        setSecret('');
        showToast(`已连接云端服务端 ${st.serverUrl}`, 'success');
      } catch (ex) {
        setAuthErr(ex instanceof Error ? ex.message : '认证失败');
      } finally {
        setAuthBusy(false);
      }
      return;
    }

    const u = username.trim();
    if (!u || (!password && !canUseSavedPassword)) {
      setAuthErr('请输入用户名和密码');
      return;
    }
    if (tab === 'register') {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{2,31}$/.test(u)) {
        setAuthErr('用户名须为 3–32 位字母、数字、下划线或连字符，且以字母/数字开头');
        return;
      }
      if (password.length < 6) {
        setAuthErr('密码长度至少 6 位');
        return;
      }
      if (password !== confirmPassword) {
        setAuthErr('两次输入的密码不一致');
        return;
      }
    }

    setAuthBusy(true);
    try {
      const st =
        tab === 'register'
          ? await desktopCloud.registerAccount(target, u, password, inviteCode.trim(), {
              rememberMe,
              rememberPassword,
            })
          : await desktopCloud.loginAccount(target, u, canUseSavedPassword ? '' : password, {
              rememberMe,
              rememberPassword,
              useSavedPassword: canUseSavedPassword,
            });
      setStatus(st);
      setPassword('');
      setPasswordDirty(false);
      setConfirmPassword('');
      setInviteCode('');
      showToast(
        tab === 'register'
          ? `注册并连接成功 @${st.username || u}${st.aiAccess ? '（AI 已解锁）' : ''}`
          : `已登录云端账号 @${st.username || u}`,
        'success'
      );
    } catch (ex) {
      setAuthErr(ex instanceof Error ? ex.message : tab === 'register' ? '注册失败' : '用户名或密码错误');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleToggleEnabled = async (next: boolean) => {
    try {
      const st = await desktopCloud.updateConfig({ enabled: next });
      setStatus(st);
      showToast(next ? '已开启桌面云端同步' : '已暂停桌面云端同步（保持纯本地模式）', 'info');
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), 'warn');
    }
  };

  const handleToggleAutoSave = async (next: boolean) => {
    try {
      const st = await desktopCloud.updateConfig({ autoSyncOnSave: next });
      setStatus(st);
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), 'warn');
    }
  };

  const loadRemoteList = async () => {
    setRemoteLoading(true);
    try {
      const man = await desktopCloud.remoteFiles();
      setRemoteMan(man);
    } catch (e) {
      showToast(`读取云端曲库失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
    } finally {
      setRemoteLoading(false);
    }
  };

  const handleSyncNow = async () => {
    if (dirty) {
      const ok = await guardUnsavedChanges('整库双向同步');
      if (!ok) return;
    }
    setSyncBusy(true);
    try {
      const { summary, status: next } = await desktopCloud.syncNow();
      setStatus(next);
      await refreshFiles();
      if (showRemote) void loadRemoteList();
      const parts = [
        `上传 ${summary.pushed}`,
        `下载 ${summary.pulled}`,
        summary.deleted ? `同步删除 ${summary.deleted}` : '',
        summary.metaSynced ? `元数据 ${summary.metaSynced}` : '',
        summary.conflicts.length ? `冲突 ${summary.conflicts.length}` : '',
      ].filter(Boolean);
      showToast(
        `同步完成：${parts.join(' · ')}`,
        summary.conflicts.length > 0 || summary.errors.length > 0 ? 'warn' : 'success'
      );
    } catch (e) {
      showToast(`同步失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
    } finally {
      setSyncBusy(false);
    }
  };

  const handleSyncSingle = async (targetPath: string, direction: 'push' | 'pull', openAfterPull = false) => {
    if (targetPath === filePath && dirty) {
      const ok = await guardUnsavedChanges(direction === 'push' ? `推送 ${targetPath}` : `拉取 ${targetPath}`);
      if (!ok) return;
    }
    setFileBusy(`${direction}:${targetPath}`);
    try {
      const { result, status: next } = await desktopCloud.syncFile(targetPath, direction, false);
      setStatus(next);
      await refreshFiles();
      if (showRemote) void loadRemoteList();
      if (direction === 'pull' && openAfterPull) {
        await openFile(targetPath, { force: true });
      }
      showToast(result.message, 'success');
    } catch (e) {
      const ae = e as ApiError & { statusPayload?: DesktopCloudStatus };
      if (ae.statusPayload) setStatus(ae.statusPayload);
      showToast(
        ae.status === 409
          ? `冲突拦截：${ae.message}，请在下方冲突列表选择保留方案`
          : `${direction === 'push' ? '推送' : '拉取'}失败: ${ae.message}`,
        ae.status === 409 ? 'warn' : 'danger'
      );
    } finally {
      setFileBusy('');
    }
  };

  const handleResolve = async (rel: string, choice: 'keep-local' | 'use-remote' | 'save-copy') => {
    setFileBusy(`resolve:${rel}`);
    try {
      const next = await desktopCloud.resolveConflict(rel, choice);
      setStatus(next);
      await refreshFiles();
      if (showRemote) void loadRemoteList();
      showToast(`已解决冲突: ${rel}`, 'success');
    } catch (e) {
      showToast(`解决冲突失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
    } finally {
      setFileBusy('');
    }
  };

  const handleLogout = async () => {
    try {
      const st = await desktopCloud.logout();
      setStatus(st);
      setRemoteMan(null);
      setShowRemote(false);
      setShowInviteBox(false);
      showToast('已断开云端账号（本地工作区文件完整保留）', 'info');
    } catch (e) {
      showToast(`退出失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
    }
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

  const remoteScores = (remoteMan?.entries ?? []).filter((e) => e.path.toLowerCase().endsWith('.tymp'));

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal-card"
        style={{ width: 'min(640px, 95vw)', display: 'flex', flexDirection: 'column' }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            {status?.connected && status.enabled ? (
              <Cloud size={15} color="var(--success)" />
            ) : (
              <CloudOff size={15} color="var(--text-muted)" />
            )}
            桌面端云同步与账号连接（可选）
          </span>
          <button className="btn btn-icon btn-sm" onClick={onClose} aria-label="关闭">
            <X size={15} />
          </button>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12, overflowY: 'auto' }}>
          <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', lineHeight: 1.5, padding: '8px 10px', borderRadius: 7, background: 'var(--bg-panel-alt)', border: '1px solid var(--border-subtle)' }}>
            桌面端<strong>始终保持本地全功能运行</strong>（本机 C99 核、MuseScore 4、SF3、SV2 桥接与本地 <code>agy</code> AI 均不受影响）。
            登录与手机端相同的账号后，即可与 <code>tymp-server</code>（默认 <code>{DEFAULT_SERVER_URL}</code>）双向同步您的独立云端曲库。
          </div>

          {/* Local Workspace Binding */}
          {status?.localWorkspace && (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, padding: '7px 10px', borderRadius: 7, background: 'var(--bg-input)', fontSize: 11.5 }}>
              <div style={{ minWidth: 0 }}>
                <span style={{ color: 'var(--text-muted)' }}>当前本地工作区：</span>
                <code style={{ fontFamily: 'var(--font-mono)', wordBreak: 'break-all' }}>{status.localWorkspace}</code>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-ghost-border"
                style={{ flexShrink: 0 }}
                onClick={async () => {
                  await switchWorkspaceDesktop();
                  const st = await desktopCloud.status();
                  setStatus(st);
                }}
              >
                <FolderOpen size={12} /> 更换目录
              </button>
            </div>
          )}

          {status?.connected ? (
            <>
              {/* Connected Account Card */}
              <div
                style={{
                  padding: 12,
                  borderRadius: 9,
                  border: `1px solid ${status.enabled ? 'var(--success)' : 'var(--border-subtle)'}`,
                  background: status.enabled ? 'rgba(34,197,94,0.08)' : 'var(--bg-panel-alt)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 9,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span style={{ color: status.enabled ? 'var(--success)' : 'var(--text-muted)', fontSize: 13 }}>●</span>
                    <span className="badge badge-info" style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                      <User size={10} /> @{status.username || 'admin'}
                    </span>
                    <span className={`badge ${status.aiAccess ? 'badge-success' : 'badge-warn'}`}>
                      {status.aiAccess ? '云端 AI 已解锁' : '基础联机（云端 AI 未解锁）'}
                    </span>
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-muted)' }}>
                      {status.serverUrl}
                    </span>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button type="button" className="btn btn-sm btn-ghost-border" onClick={() => void handlePing()} disabled={pinging}>
                      <Activity size={11} /> {pinging ? '测速中…' : '测速'}
                    </button>
                    <button type="button" className="btn btn-sm btn-ghost-border" onClick={() => void handleLogout()}>
                      <LogOut size={11} /> 退出账号
                    </button>
                  </div>
                </div>

                {pingRes && (
                  <div style={{ fontSize: 11, color: pingRes.ok ? 'var(--success)' : 'var(--danger)' }}>
                    {pingRes.ok
                      ? `连接正常 · 延迟 ${pingRes.latencyMs} ms · API v${pingRes.apiVersion ?? 1}${pingRes.authenticated ? ' · 会话有效' : ' · 会话已失效，请重新登录'}`
                      : `连接失败：${pingRes.error}`}
                  </div>
                )}

                <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 12 }}>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={status.enabled}
                      onChange={(e) => void handleToggleEnabled(e.target.checked)}
                    />
                    <strong>启用云端同步</strong>
                  </label>
                  <label
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer', opacity: status.enabled ? 1 : 0.55 }}
                    title="仅自动推送已同步/已跟踪过的谱面，绝不静默上传未同步的本地私有文件"
                  >
                    <input
                      type="checkbox"
                      checked={status.autoSyncOnSave}
                      disabled={!status.enabled}
                      onChange={(e) => void handleToggleAutoSave(e.target.checked)}
                    />
                    保存已跟踪谱面时自动推送（不上传未同步私有文件）
                  </label>
                </div>

                <div style={{ fontSize: 11, color: 'var(--text-muted)', display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                  <span>当前目录已跟踪：{status.trackedCount} 份</span>
                  {status.lastSyncAt && <span>上次同步：{new Date(status.lastSyncAt).toLocaleString()}</span>}
                </div>

                {status.lastError && (
                  <div style={{ fontSize: 11, color: 'var(--warn)', wordBreak: 'break-word' }}>
                    提示：{status.lastError}
                  </div>
                )}

                {!status.aiAccess && status.role === 'user' && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, borderTop: '1px solid var(--border-subtle)', paddingTop: 8 }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                        可在电脑端为该账号输入邀请码，手机端将同步永久解锁云端 AI：
                      </span>
                      <button type="button" className="btn btn-sm btn-ghost-border" onClick={() => setShowInviteBox((v) => !v)}>
                        <KeyRound size={11} /> 输入邀请码
                      </button>
                    </div>
                    {showInviteBox && (
                      <div style={{ display: 'flex', gap: 6 }}>
                        <input
                          type="password"
                          value={inlineInvite}
                          onChange={(e) => setInlineInvite(e.target.value)}
                          placeholder="输入服务端 Token 邀请码"
                          style={{ flex: 1, background: 'var(--bg-input)', border: '1px solid var(--border-subtle)', borderRadius: 6, padding: '5px 8px', fontSize: 12 }}
                        />
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={inlineInviteBusy || !inlineInvite.trim()}
                          onClick={async () => {
                            setInlineInviteBusy(true);
                            try {
                              const next = await desktopCloud.redeemInvite(inlineInvite.trim());
                              setStatus(next);
                              setInlineInvite('');
                              setShowInviteBox(false);
                              showToast('邀请码验证成功，该账号已永久解锁云端 AI', 'success');
                            } catch (ex) {
                              showToast(ex instanceof Error ? ex.message : '邀请码无效', 'danger');
                            } finally {
                              setInlineInviteBusy(false);
                            }
                          }}
                        >
                          {inlineInviteBusy ? '验证中…' : '确认解锁'}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Sync Action Buttons */}
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={syncBusy || !status.enabled}
                  onClick={() => void handleSyncNow()}
                  title="将当前本地工作区内的所有 .tymp 及侧车元数据与云端账号双向同步（同名无基线文件自动拦截为冲突，绝不静默覆盖）"
                >
                  <RefreshCw size={13} className={syncBusy ? 'spin' : undefined} />
                  {syncBusy ? '双向同步中…' : '立即双向同步整个工作区'}
                </button>
                {filePath && !fileIsExternal && (
                  <>
                    <button
                      type="button"
                      className="btn btn-ghost-border"
                      disabled={Boolean(fileBusy) || syncBusy}
                      onClick={() => void handleSyncSingle(filePath, 'push')}
                      title={`仅上传当前打开的 ${filePath}（不影响同目录其他本地文件）`}
                    >
                      <ArrowUpFromLine size={13} /> 仅推送当前谱面
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost-border"
                      disabled={Boolean(fileBusy) || syncBusy}
                      onClick={() => void handleSyncSingle(filePath, 'pull', true)}
                      title={`仅从云端下载 ${filePath}（旧版自动保存快照）`}
                    >
                      <ArrowDownToLine size={13} /> 仅拉取当前谱面
                    </button>
                  </>
                )}
                {filePath && fileIsExternal && (
                  <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    当前为工作区外本地文件（仅原位保存，不参与云同步）
                  </span>
                )}
                <button
                  type="button"
                  className="btn btn-ghost-border"
                  style={{ marginLeft: 'auto' }}
                  onClick={() => {
                    const next = !showRemote;
                    setShowRemote(next);
                    if (next) void loadRemoteList();
                  }}
                >
                  {showRemote ? '收起云端曲库' : '查看云端曲库'}
                </button>
              </div>

              {/* 3-Way Conflict Resolver */}
              {status.conflicts.length > 0 && (
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    padding: 10,
                    borderRadius: 8,
                    background: 'var(--warn-soft)',
                    border: '1px solid var(--warn)',
                  }}
                >
                  <div style={{ fontWeight: 700, fontSize: 12.5, color: 'var(--warn)', display: 'flex', alignItems: 'center', gap: 6 }}>
                    <AlertTriangle size={14} /> 检测到 {status.conflicts.length} 个同步冲突（已保护原稿）
                  </div>
                  {status.conflicts.map((c) => (
                    <div key={c.path} style={{ background: 'var(--bg-panel)', padding: 8, borderRadius: 6, display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <div style={{ fontFamily: 'var(--font-mono)', fontSize: 12, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span>{c.path}</span>
                        <span className={`badge ${c.kind === 'create-exists' ? 'badge-danger' : 'badge-warn'}`}>
                          {c.kind === 'create-exists' ? '同名冲突' : c.kind === 'delete-modified' ? '删改冲突' : '双端修改冲突'}
                        </span>
                      </div>
                      {c.detail && <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{c.detail}</div>}
                      <div style={{ fontSize: 10.5, color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
                        本地 {c.localSha256 ? c.localSha256.slice(0, 8) : '(已删)'} · 云端 {c.remoteSha256 ? c.remoteSha256.slice(0, 8) : '(已删)'}
                      </div>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={Boolean(fileBusy)}
                          onClick={() => void handleResolve(c.path, 'keep-local')}
                        >
                          {c.kind === 'delete-modified' && !c.localSha256 ? '确认删除云端版' : '保留电脑版覆盖云端'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost-border"
                          disabled={Boolean(fileBusy)}
                          onClick={() => void handleResolve(c.path, 'use-remote')}
                        >
                          {c.kind === 'delete-modified' && !c.remoteSha256 ? '确认删除本地版（先快照）' : '采用云端版（本地先快照）'}
                        </button>
                        {c.localSha256 && c.remoteSha256 && (
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost-border"
                            disabled={Boolean(fileBusy)}
                            onClick={() => void handleResolve(c.path, 'save-copy')}
                          >
                            本地另存副本并拉取云端
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Remote Cloud Files Viewer */}
              {showRemote && (
                <div style={{ border: '1px solid var(--border-subtle)', borderRadius: 8, padding: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12, fontWeight: 700 }}>
                    <span>云端曲库（{remoteScores.length} 份 .tymp）</span>
                    <button type="button" className="btn btn-sm btn-ghost-border" disabled={remoteLoading} onClick={() => void loadRemoteList()}>
                      <RefreshCw size={11} className={remoteLoading ? 'spin' : undefined} /> 刷新
                    </button>
                  </div>
                  {remoteLoading && !remoteMan ? (
                    <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>读取中…</div>
                  ) : remoteScores.length === 0 ? (
                    <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>云端暂无乐谱，可点击「仅推送当前谱面」或「立即双向同步」上传。</div>
                  ) : (
                    <div style={{ maxHeight: 190, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 4 }}>
                      {remoteScores.map((ent) => (
                        <div
                          key={ent.path}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                            padding: '5px 8px',
                            borderRadius: 6,
                            background: 'var(--bg-input)',
                            fontSize: 11.5,
                          }}
                        >
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontFamily: 'var(--font-mono)', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {ent.path}
                            </div>
                            <div style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                              {(ent.size / 1024).toFixed(1)} KB · {ent.sha256.slice(0, 8)} · {new Date(ent.mtime).toLocaleString()}
                            </div>
                          </div>
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost-border"
                            style={{ flexShrink: 0 }}
                            disabled={Boolean(fileBusy)}
                            onClick={() => void handleSyncSingle(ent.path, 'pull', true)}
                          >
                            <ArrowDownToLine size={11} /> 拉取打开
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          ) : (
            /* Login / Register / Secret Connect Form */
            <form onSubmit={(e) => void handleAuthSubmit(e)} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {status?.sessionExpired && (
                <div
                  data-testid="desktop-session-expired-banner"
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
                  <span>
                    {status.lastError || '检测到云端登录会话已过期，已自动退出云端连接，请重新登录。'}
                    {status.hasSavedPassword ? '（已加载本机加密记住的密码，直接点击下方登录即可）' : ''}
                  </span>
                </div>
              )}
              <div className="field">
                <label>云端服务端地址（默认 {DEFAULT_SERVER_URL}）</label>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    style={{ flex: 1 }}
                    value={serverUrl}
                    onChange={(e) => setServerUrl(e.target.value)}
                    placeholder={DEFAULT_SERVER_URL}
                  />
                  <button type="button" className="btn btn-ghost-border" onClick={() => void handlePing()} disabled={pinging}>
                    <Activity size={13} /> {pinging ? '测速中…' : '测速'}
                  </button>
                </div>
                {pingRes && (
                  <span style={{ fontSize: 11, marginTop: 3, color: pingRes.ok ? 'var(--success)' : 'var(--danger)' }}>
                    {pingRes.ok
                      ? `✔ 已连通 (${pingRes.latencyMs} ms · API v${pingRes.apiVersion ?? 1}${pingRes.allowRegister ? ' · 支持注册' : ''})`
                      : `✘ 无法连通：${pingRes.error}`}
                  </span>
                )}
              </div>

              <div style={{ display: 'flex', gap: 6 }}>
                <button type="button" style={tabBtnStyle(tab === 'login')} onClick={() => { setTab('login'); setAuthErr(''); }}>
                  账号登录
                </button>
                <button type="button" style={tabBtnStyle(tab === 'register')} onClick={() => { setTab('register'); setAuthErr(''); }}>
                  注册账号
                </button>
                <button type="button" style={tabBtnStyle(tab === 'secret')} onClick={() => { setTab('secret'); setAuthErr(''); }}>
                  密钥/Token
                </button>
              </div>

              {tab === 'secret' ? (
                <>
                  <div className="field">
                    <label>{staticToken ? '静态 Bearer API Token' : '管理员密码'}</label>
                    <input
                      type="password"
                      value={secret}
                      onChange={(e) => setSecret(e.target.value)}
                      placeholder={staticToken ? '粘贴服务端 --token' : '输入服务端管理员密码'}
                    />
                  </div>
                  <label style={{ fontSize: 11.5, display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                    <input type="checkbox" checked={staticToken} onChange={(e) => setStaticToken(e.target.checked)} />
                    作为静态 API Token 直接使用（不换取会话 Token）
                  </label>
                </>
              ) : (
                <>
                  <div className="grid-2">
                    <div className="field">
                      <label>用户名</label>
                      <input
                        type="text"
                        autoCapitalize="none"
                        autoCorrect="off"
                        value={username}
                        onChange={(e) => setUsername(e.target.value)}
                        placeholder="与手机端相同的用户名"
                      />
                    </div>
                    <div className="field">
                      <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                        <span>
                          密码
                          {canUseSavedPassword && (
                            <span className="badge badge-success" style={{ marginLeft: 6, fontSize: 10, padding: '1px 5px' }}>
                              已记住密码
                            </span>
                          )}
                        </span>
                        {status?.hasSavedPassword && tab === 'login' && (
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost-border"
                            style={{ height: 20, padding: '0 6px', fontSize: 10.5, gap: 3 }}
                            onClick={() => void handleClearSavedPassword()}
                            title="擦除本机 DPAPI 保存的加密密码"
                          >
                            <Trash2 size={10} /> 清除
                          </button>
                        )}
                      </label>
                      <div style={{ display: 'flex', gap: 5, alignItems: 'center' }}>
                        <input
                          style={{ flex: 1 }}
                          type={showPassword ? 'text' : 'password'}
                          value={password}
                          onChange={(e) => {
                            setPassword(e.target.value);
                            setPasswordDirty(true);
                          }}
                          placeholder={
                            canUseSavedPassword
                              ? '••••••••（已加密记住，直接点登录或重输覆盖）'
                              : tab === 'register'
                              ? '至少 6 位密码'
                              : '输入账号密码'
                          }
                        />
                        {!canUseSavedPassword && (
                          <button
                            type="button"
                            className="btn btn-icon btn-ghost-border"
                            style={{ width: 32, height: 32, flexShrink: 0 }}
                            onClick={() => setShowPassword((v) => !v)}
                            aria-label={showPassword ? '隐藏密码' : '显示密码'}
                            title={showPassword ? '隐藏密码' : '显示密码'}
                          >
                            {showPassword ? <EyeOff size={13} /> : <Eye size={13} />}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                  {tab === 'register' && (
                    <div className="grid-2">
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
                        <label>AI 邀请码（选填）</label>
                        <input
                          type="password"
                          value={inviteCode}
                          onChange={(e) => setInviteCode(e.target.value)}
                          placeholder="留空可正常同步；填入永久解锁手机云端 AI"
                        />
                      </div>
                    </div>
                  )}
                </>
              )}

              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                {!(tab === 'secret' && staticToken) && (
                  <label style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 7, color: 'var(--text-secondary)', cursor: 'pointer', userSelect: 'none' }}>
                    <input
                      type="checkbox"
                      checked={rememberMe}
                      onChange={(e) => setRememberMe(e.target.checked)}
                    />
                    <span>
                      保持登录（<strong>30 天</strong>免重复登录，重启服务端不掉线）
                    </span>
                  </label>
                )}
                {tab !== 'secret' && (
                  <label style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 7, color: 'var(--text-secondary)', cursor: 'pointer', userSelect: 'none' }}>
                    <input
                      type="checkbox"
                      checked={rememberPassword}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setRememberPassword(checked);
                        if (!checked && status?.hasSavedPassword) {
                          void handleClearSavedPassword();
                        }
                      }}
                    />
                    <span>记住密码（本机 DPAPI 加密保存，密码明文不回传界面）</span>
                  </label>
                )}
              </div>

              {authErr && <div style={{ color: 'var(--danger)', fontSize: 12 }}>{authErr}</div>}

              <button type="submit" className="btn btn-primary" style={{ alignSelf: 'flex-start', height: 35 }} disabled={authBusy}>
                <Lock size={13} />{' '}
                {authBusy
                  ? '连接验证中…'
                  : tab === 'register'
                  ? '注册并连接云端'
                  : canUseSavedPassword
                  ? '使用已记住密码登录'
                  : '登录并连接云端'}
              </button>
            </form>
          )}

          <div style={{ fontSize: 10.5, color: 'var(--text-muted)', display: 'flex', gap: 6, alignItems: 'flex-start', lineHeight: 1.45 }}>
            <Shield size={13} style={{ flexShrink: 0, marginTop: 1 }} />
            <span>
              会话令牌加密级隔离保存在本机用户配置目录（<code>cloud_sync.json</code>，<code>0600</code> 权限），绝不写入乐谱目录。
              同步索引按「服务端 + 账号 + 工作区」独立隔离，拉取覆盖前自动在 <code>.tymp-snapshots</code> 创建快照，支持一键回滚。
            </span>
          </div>
        </div>

        <div className="modal-footer">
          <button className="btn btn-ghost-border" onClick={onClose}>
            完成
          </button>
        </div>
      </div>
    </div>
  );
};
