import React, { useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  Cloud,
  CloudOff,
  Globe,
  KeyRound,
  LogOut,
  Plus,
  QrCode,
  RefreshCw,
  Shield,
  Trash2,
  User,
  X,
} from 'lucide-react';
import { api, engineController, type EngineMode, type ServerProfile, type SyncConflictInfo } from '../api/client';
import {
  canEncryptCredentialsLocally,
  clearSavedCredential,
  credentialStorageBackendLabel,
  isRememberPasswordEnabled,
  loadSavedCredential,
  saveCredential,
  setRememberPasswordEnabled,
} from '../api/savedCredentials';
import {
  DEFAULT_SERVER_URL,
  exchangePasswordForToken,
  loadRememberedAccount,
  loginAccountForToken,
  normalizeServerUrl,
  parsePairingString,
  pingServer,
  registerAccountForToken,
  saveRememberedAccount,
  type PingResult,
} from '../api/serverProfiles';
import { isCapacitorNative } from '../platform/mobileBridge';
import { useStudioStore } from '../store/studioStore';

export const ServerPairModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const showToast = useStudioStore((s) => s.showToast);
  const boot = useStudioStore((s) => s.boot);
  const guardUnsavedChanges = useStudioStore((s) => s.guardUnsavedChanges);
  const flushPendingMeta = useStudioStore((s) => s.flushPendingMeta);
  const clearActiveDocument = useStudioStore((s) => s.clearActiveDocument);
  const refreshFiles = useStudioStore((s) => s.refreshFiles);
  const filePath = useStudioStore((s) => s.filePath);
  const openFile = useStudioStore((s) => s.openFile);
  const auth = useStudioStore((s) => s.auth);
  const redeemInviteCode = useStudioStore((s) => s.redeemInviteCode);

  const [settings, setSettings] = useState(() => engineController.getSettings());
  const [pendingCount, setPendingCount] = useState(() => engineController.getPendingSyncCount());
  const [conflicts, setConflicts] = useState<SyncConflictInfo[]>(() => engineController.getConflicts());
  const [pings, setPings] = useState<Record<string, PingResult>>({});
  const [syncing, setSyncing] = useState(false);

  // Active-account inline invite unlock
  const [showInviteBox, setShowInviteBox] = useState(false);
  const [inlineInvite, setInlineInvite] = useState('');
  const [inlineInviteBusy, setInlineInviteBusy] = useState(false);

  // Add / pair form
  const [pairRaw, setPairRaw] = useState('');
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [acctUser, setAcctUser] = useState('');
  const [acctInvite, setAcctInvite] = useState('');
  const [authInput, setAuthInput] = useState('');
  const [authInputKind, setAuthInputKind] = useState<'account-login' | 'account-register' | 'password' | 'token' | 'none'>('account-login');
  const [rememberMe, setRememberMe] = useState<boolean>(() => loadRememberedAccount().remember);
  const canEncryptPw = canEncryptCredentialsLocally();
  const [rememberPassword, setRememberPassword] = useState<boolean>(() => canEncryptPw && isRememberPasswordEnabled());
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (authInputKind !== 'account-login') return;
    const norm = normalizeServerUrl(url);
    if (!norm) return;
    let alive = true;
    void loadSavedCredential(norm).then((cred) => {
      if (!alive || !cred) return;
      setAcctUser((prev) => prev || cred.username);
      setAuthInput((prev) => prev || cred.password);
      setRememberPassword(true);
    });
    return () => {
      alive = false;
    };
  }, [url, authInputKind]);

  useEffect(() => {
    void engineController.refreshPendingCount();
    return engineController.onChange(() => {
      setSettings(engineController.getSettings());
      setPendingCount(engineController.getPendingSyncCount());
      setConflicts(engineController.getConflicts());
    });
  }, []);

  const switchBackendSafely = async (actionLabel: string, mutate: () => Promise<void> | void): Promise<boolean> => {
    const ok = await guardUnsavedChanges(actionLabel);
    if (!ok) return false;
    await flushPendingMeta();
    clearActiveDocument();
    await mutate();
    await boot();
    return true;
  };

  const handleModeSwitch = async (next: EngineMode) => {
    if (next === settings.mode) return;
    if ((next === 'hybrid' || next === 'remote') && isCapacitorNative() && !settings.activeServerId) {
      showToast('请先添加并选中一个自托管服务器节点', 'warn');
      return;
    }
    const label = next === 'hybrid' ? '🟢 在线同步 (Hybrid)' : next === 'remote' ? '🌐 远端直连 (Remote)' : '✈️ 离线单机 (Offline)';
    const switched = await switchBackendSafely(`切换至 ${label}`, () => {
      engineController.setMode(next);
    });
    if (switched) {
      showToast(`已切换至 ${label}`, 'success');
    }
  };

  const handlePing = async (prof: ServerProfile) => {
    const tok = await engineController.getEffectiveToken(prof.id);
    const res = await pingServer(prof.url, tok);
    setPings((prev) => ({ ...prev, [prof.id]: res }));
    if (res.ok) {
      await engineController.upsertProfile(
        {
          ...prof,
          lastPingMs: res.latencyMs,
          lastCapabilities: res.capabilities,
          lastConnectedAt: new Date().toISOString(),
        },
        undefined,
        { activate: false }
      );
    }
  };

  const handleParsePair = () => {
    const parsed = parsePairingString(pairRaw);
    if (!parsed || !parsed.url) {
      showToast('无法解析连接串（支持 tymp://pair?... / JSON / 网址）', 'warn');
      return;
    }
    setUrl(parsed.url);
    if (parsed.name) setName(parsed.name);
    if (parsed.token) {
      setAuthInput(parsed.token);
      setAuthInputKind('token');
    }
    showToast('已解析配对信息，点击「测试并保存节点」即可连接', 'info');
  };

  const handleSaveProfile = async () => {
    const normUrl = normalizeServerUrl(url);
    if (!normUrl) {
      showToast(`请输入服务器地址（如 ${DEFAULT_SERVER_URL} 或 https://music.example.com）`, 'warn');
      return;
    }
    setBusy(true);
    try {
      let token = '';
      let resolvedUsername: string | undefined;
      let resolvedAiAccess: boolean | undefined;
      let resolvedAuthKind: ServerProfile['authKind'] = 'none';
      let persistToken = true;

      if (authInputKind === 'account-login') {
        if (!acctUser.trim() || !authInput) {
          showToast('请输入用户名和密码', 'warn');
          setBusy(false);
          return;
        }
        const res = await loginAccountForToken(normUrl, acctUser.trim(), authInput, rememberMe);
        token = res.token;
        resolvedUsername = res.username;
        resolvedAiAccess = res.aiAccess;
        resolvedAuthKind = 'account';
        persistToken = res.rememberMe !== false;
        saveRememberedAccount(rememberMe, res.username || acctUser.trim());
        setRememberPasswordEnabled(rememberPassword && canEncryptPw);
        if (rememberPassword && canEncryptPw) {
          await saveCredential(normUrl, res.username || acctUser.trim(), authInput);
        } else {
          await clearSavedCredential(normUrl);
        }
      } else if (authInputKind === 'account-register') {
        if (!acctUser.trim() || !authInput) {
          showToast('请输入要注册的用户名和密码（≥6 位）', 'warn');
          setBusy(false);
          return;
        }
        const res = await registerAccountForToken(normUrl, acctUser.trim(), authInput, acctInvite.trim(), rememberMe);
        token = res.token;
        resolvedUsername = res.username;
        resolvedAiAccess = res.aiAccess;
        resolvedAuthKind = 'account';
        persistToken = res.rememberMe !== false;
        saveRememberedAccount(rememberMe, res.username || acctUser.trim());
        setRememberPasswordEnabled(rememberPassword && canEncryptPw);
        if (rememberPassword && canEncryptPw) {
          await saveCredential(normUrl, res.username || acctUser.trim(), authInput);
        } else {
          await clearSavedCredential(normUrl);
        }
      } else if (authInputKind === 'password' && authInput.trim()) {
        const res = await exchangePasswordForToken(normUrl, authInput.trim(), rememberMe);
        token = res.token;
        resolvedUsername = res.username;
        resolvedAiAccess = res.aiAccess ?? true;
        resolvedAuthKind = 'bearer';
        persistToken = res.rememberMe !== false;
      } else if (authInputKind === 'token' && authInput.trim()) {
        token = authInput.trim();
        resolvedAiAccess = true;
        resolvedAuthKind = 'bearer';
        persistToken = true;
      }

      const pr = await pingServer(normUrl, token);
      const id = `srv-${Date.now().toString(36)}`;
      const label = name.trim() || (resolvedUsername ? `${new URL(normUrl).host} (@${resolvedUsername})` : new URL(normUrl).host);
      const prof: ServerProfile = {
        id,
        name: label,
        url: normUrl,
        authKind: resolvedAuthKind,
        username: resolvedUsername ?? pr.username,
        aiAccess: resolvedAiAccess ?? pr.aiAccess,
        useWasmAccel: true,
        lastPingMs: pr.ok ? pr.latencyMs : undefined,
        lastCapabilities: pr.capabilities,
        lastConnectedAt: pr.ok ? new Date().toISOString() : undefined,
      };
      // Do NOT switch active server until unsaved changes check passes!
      await engineController.upsertProfile(prof, token, { activate: false, persistToken });
      setPings((prev) => ({ ...prev, [id]: pr }));
      setName('');
      setUrl('');
      setAcctUser('');
      setAcctInvite('');
      setAuthInput('');
      setPairRaw('');

      if (pr.ok) {
        const switched = await switchBackendSafely(`切换至新配对节点「${label}」`, () => {
          engineController.setActiveServer(id);
          if (settings.mode === 'offline') {
            engineController.setMode('hybrid');
          }
        });
        if (switched) {
          showToast(
            `节点「${label}」已配对并启用（${pr.latencyMs} ms${pr.authEnabled && !pr.authenticated ? ' · 需鉴权' : ''}）`,
            pr.authEnabled && !pr.authenticated ? 'warn' : 'success'
          );
        } else {
          showToast(`节点「${label}」已保存（已保留当前未保存文档，未切换节点）`, 'info');
        }
      } else {
        showToast(`节点已保存，但当前 ping 失败: ${pr.error || '不可达'}（稍后可离线续写）`, 'warn');
      }
    } catch (e) {
      showToast(`配对失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
    } finally {
      setBusy(false);
    }
  };

  const handleSyncNow = async () => {
    setSyncing(true);
    try {
      const sum = await engineController.syncNow();
      await refreshFiles();
      if (sum.conflicts.length > 0) {
        showToast(`同步完成（推 ${sum.pushed} / 拉 ${sum.pulled}），发现 ${sum.conflicts.length} 处冲突需确认`, 'warn');
      } else if (sum.errors.length > 0) {
        showToast(`同步提示: ${sum.errors[0]}`, 'warn');
      } else {
        showToast(`同步成功：推送 ${sum.pushed} · 拉取 ${sum.pulled} · 待传 ${sum.queued}`, 'success');
      }
    } catch (e) {
      showToast(`同步失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
    } finally {
      setSyncing(false);
    }
  };

  const handleResolveConflict = async (path: string, choice: 'keep-local' | 'use-remote' | 'save-copy') => {
    try {
      const before = useStudioStore.getState();
      if (before.filePath === path && before.dirty && !(await guardUnsavedChanges('处理同步冲突'))) return;
      const content = useStudioStore.getState().content;
      const res = await engineController.resolveConflict(path, choice);
      await refreshFiles();
      const current = useStudioStore.getState();
      if (current.filePath === path && current.content === content) {
        await openFile(path, { force: true });
      }
      showToast(
        choice === 'save-copy' && res.conflictCopyPath
          ? `已保留服务器版，手机改动另存为 ${res.conflictCopyPath}`
          : choice === 'keep-local'
          ? `已用手机版覆盖服务器 ${path}`
          : `已采用服务器最新版 ${path}`,
        'success'
      );
    } catch (e) {
      showToast(`解决冲突失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
    }
  };

  const activeMode = settings.mode;
  const activeProf = settings.profiles.find((p) => p.id === settings.activeServerId);
  const isPlainHttp = Boolean(activeProf?.url.startsWith('http://'));

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal-card" style={{ width: 'min(640px, 96vw)' }} onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <Cloud size={16} color="var(--accent)" />
            运行模式与多节点联网配对
          </span>
          <button className="btn btn-icon" onClick={onClose} aria-label="关闭">
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {/* 3-mode selector */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8 }}>
            {[
              {
                id: 'hybrid' as const,
                icon: <Cloud size={16} />,
                title: '🟢 在线同步',
                desc: '本地 WASM 0ms 解析 + SHA-256 双向同步 + 断网补传 + AI/MS4/SV2',
              },
              {
                id: 'remote' as const,
                icon: <Globe size={16} />,
                title: '🌐 远端直连',
                desc: '直接读写服务器大曲库 + 可选本地 WASM 加速解析',
              },
              {
                id: 'offline' as const,
                icon: <CloudOff size={16} />,
                title: '✈️ 离线单机',
                desc: '纯本地 OPFS/Documents + 纯 C99 WASM（含 .svp v196）',
              },
            ].map((m) => (
              <button
                key={m.id}
                type="button"
                className={`mobile-menu-tile ${activeMode === m.id ? 'active' : ''}`}
                style={{ minHeight: 82, alignItems: 'flex-start', textAlign: 'left', padding: '10px 10px' }}
                onClick={() => void handleModeSwitch(m.id)}
                data-testid={`engine-mode-${m.id}`}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, fontSize: 12.5 }}>
                  {m.title}
                </div>
                <div style={{ fontSize: 10.5, color: 'var(--text-secondary)', fontWeight: 400, lineHeight: 1.35 }}>
                  {m.desc}
                </div>
              </button>
            ))}
          </div>

          {activeMode === 'remote' && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--text-secondary)' }}>
              <input
                type="checkbox"
                checked={settings.useWasmAccelInRemote}
                onChange={(e) => engineController.setUseWasmAccelInRemote(e.target.checked)}
              />
              远端直连模式下启用本地 C99 WASM 加速 AST 解析（弱网省流量，不每次按键上传大谱）
            </label>
          )}

          {/* Sync Status & Outbox Bar */}
          {activeMode === 'hybrid' && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                padding: '8px 10px',
                borderRadius: 8,
                background: 'var(--bg-panel-alt)',
                border: '1px solid var(--border-subtle)',
                flexWrap: 'wrap',
              }}
            >
              <div style={{ fontSize: 12 }}>
                <strong>待同步队列 (syncOutbox)：</strong>{' '}
                <span className={`badge ${pendingCount > 0 ? 'badge-warn' : 'badge-success'}`}>
                  {pendingCount > 0 ? `待同步 ${pendingCount} 项` : '已全部同步'}
                </span>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={syncing}
                onClick={() => void handleSyncNow()}
              >
                <RefreshCw size={12} /> {syncing ? '同步中…' : '立即双向同步'}
              </button>
            </div>
          )}

          {/* 3-way Conflict Resolver */}
          {conflicts.length > 0 && (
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
                <AlertTriangle size={14} /> 检测到 {conflicts.length} 个文件双端同时修改（409 Conflict）
              </div>
              {conflicts.map((c) => (
                <div key={c.path} style={{ background: 'var(--bg-panel)', padding: 8, borderRadius: 6, display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div style={{ fontFamily: 'var(--font-mono)', fontSize: 12, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span>{c.path}</span>
                    {c.kind === 'create-exists' && <span className="badge badge-danger">同名新建冲突</span>}
                    {c.kind === 'delete-modified' && <span className="badge badge-warn">删除与远端修改冲突</span>}
                  </div>
                  <div style={{ fontSize: 10.5, color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
                    {c.kind === 'delete-modified' ? '本地已删除' : `本地 ${c.localSha256.slice(0, 8)}`} · 远端 {c.remoteSha256.slice(0, 8)}
                    {c.remoteMtime ? ` · ${c.remoteMtime}` : ''}
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <button className="btn btn-sm btn-primary" onClick={() => void handleResolveConflict(c.path, 'keep-local')}>
                      {c.kind === 'delete-modified' ? '确认删除服务器版' : c.kind === 'create-exists' ? '明确覆盖服务器原稿' : '保留手机版'}
                    </button>
                    <button className="btn btn-sm btn-ghost-border" onClick={() => void handleResolveConflict(c.path, 'use-remote')}>
                      {c.kind === 'delete-modified' ? '恢复服务器版' : '采用服务器版'}
                    </button>
                    {c.kind !== 'delete-modified' && (
                      <button className="btn btn-sm btn-ghost-border" onClick={() => void handleResolveConflict(c.path, 'save-copy')}>
                        {c.kind === 'create-exists' ? '本地新稿改名另存' : '另存冲突副本对比'}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Saved Server Profiles */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ fontWeight: 700, fontSize: 12, color: 'var(--text-secondary)' }}>
              已保存服务器节点（{settings.profiles.length}）
            </div>
            {settings.profiles.length === 0 ? (
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)', padding: '8px 10px', borderRadius: 6, background: 'var(--bg-input)' }}>
                尚未添加外部节点（Web 浏览器访问 `--serve` 时默认连接当前同源服务器）。
              </div>
            ) : (
              settings.profiles.map((p) => {
                const isAct = p.id === settings.activeServerId;
                const pr = pings[p.id];
                const caps = pr?.capabilities ?? p.lastCapabilities;
                const ms = pr ? (pr.ok ? pr.latencyMs : -1) : p.lastPingMs;
                return (
                  <div
                    key={p.id}
                    style={{
                      padding: '8px 10px',
                      borderRadius: 8,
                      border: `1px solid ${isAct ? 'var(--accent)' : 'var(--border-subtle)'}`,
                      background: isAct ? 'var(--accent-soft)' : 'var(--bg-panel-alt)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 5,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 700, fontSize: 12.5, display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span style={{ color: ms !== undefined && ms >= 0 ? 'var(--success)' : 'var(--text-muted)' }}>●</span>
                          {p.name}
                          {ms !== undefined && (
                            <span className={`badge ${ms >= 0 ? 'badge-success' : 'badge-danger'}`}>
                              {ms >= 0 ? `${ms} ms` : '离线'}
                            </span>
                          )}
                        </div>
                        <div style={{ fontFamily: 'var(--font-mono)', fontSize: 10.5, color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {p.url}
                        </div>
                        {(p.username || (isAct && auth?.authenticated && (auth.username || auth.rememberMe))) && (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 5, marginTop: 3, flexWrap: 'wrap' }}>
                            {(p.username || (isAct && auth?.username)) && (
                              <span className="badge badge-info" style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                                <User size={10} /> @{isAct && auth?.username ? auth.username : p.username}
                              </span>
                            )}
                            {(isAct && typeof auth?.aiAccess === 'boolean' ? auth.aiAccess : p.aiAccess) ? (
                              <span className="badge badge-success">AI 已解锁</span>
                            ) : (
                              <span className="badge badge-warn">AI 未解锁（需邀请码）</span>
                            )}
                            {isAct && auth?.authenticated && auth.rememberMe && (
                              <span
                                className="badge badge-info"
                                title={
                                  auth.expiresAt
                                    ? `已开启 30 天免登录（滑动续期），当前有效期至 ${new Date(auth.expiresAt).toLocaleString()}`
                                    : '已开启 30 天免登录（滑动续期）'
                                }
                              >
                                30天免登录
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                      <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                        <button className="btn btn-sm btn-ghost-border" onClick={() => void handlePing(p)} title="测速 / 检查能力">
                          <Activity size={12} /> 测速
                        </button>
                        <button
                          className={`btn btn-sm ${isAct ? 'btn-success' : 'btn-primary'}`}
                          onClick={async () => {
                            if (isAct && settings.mode !== 'offline') return;
                            const switched = await switchBackendSafely(`切换至节点「${p.name}」`, () => {
                              engineController.setActiveServer(p.id);
                              if (settings.mode === 'offline') engineController.setMode('hybrid');
                            });
                            if (switched) {
                              showToast(`已切换至节点「${p.name}」`, 'success');
                            }
                          }}
                        >
                          {isAct ? <><Check size={12} /> 当前</> : '选用'}
                        </button>
                        <button
                          className="btn btn-icon btn-sm btn-danger"
                          onClick={async () => {
                            if (isAct && settings.mode !== 'offline') {
                              await switchBackendSafely(`删除当前活动节点「${p.name}」`, async () => {
                                await engineController.removeProfile(p.id);
                              });
                            } else {
                              await engineController.removeProfile(p.id);
                            }
                          }}
                          aria-label="删除节点"
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>
                    {isAct && settings.mode !== 'offline' && auth?.authEnabled && auth.authenticated && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 2 }}>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {auth.aiAccess === false && (
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost-border"
                              onClick={() => setShowInviteBox((v) => !v)}
                            >
                              <KeyRound size={11} /> 输入邀请码解锁 AI
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost-border"
                            onClick={async () => {
                              const ok = await switchBackendSafely('退出当前账号', async () => {
                                await api.logout();
                              });
                              if (ok) {
                                showToast('已退出账号，请重新登录或切换账号', 'info');
                                onClose();
                              }
                            }}
                          >
                            <LogOut size={11} /> 退出 / 切换账号
                          </button>
                        </div>
                        {showInviteBox && auth.aiAccess === false && (
                          <div style={{ display: 'flex', gap: 6 }}>
                            <input
                              type="password"
                              value={inlineInvite}
                              onChange={(e) => setInlineInvite(e.target.value)}
                              placeholder="粘贴 AI 邀请码（服务端 Token）"
                              style={{ flex: 1, background: 'var(--bg-input)', border: '1px solid var(--border-subtle)', borderRadius: 6, padding: '5px 8px', fontSize: 11.5 }}
                            />
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={inlineInviteBusy || !inlineInvite.trim()}
                              onClick={async () => {
                                setInlineInviteBusy(true);
                                try {
                                  await redeemInviteCode(inlineInvite.trim());
                                  setInlineInvite('');
                                  setShowInviteBox(false);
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
                    {caps && (
                      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                        <span className={`badge ${caps.ms4 ? 'badge-success' : 'badge-warn'}`}>MS4 {caps.ms4 ? '✓' : '×'}</span>
                        <span className={`badge ${caps.sf ? 'badge-success' : 'badge-warn'}`}>SF3 {caps.sf ? '✓' : '×'}</span>
                        <span className={`badge ${caps.agy ? 'badge-success' : 'badge-warn'}`}>AI {caps.agy ? '✓' : '×'}</span>
                        <span className={`badge ${caps.sv2 ? 'badge-success' : 'badge-warn'}`}>SV2 {caps.sv2 ? '✓' : '×'}</span>
                        <span className="badge badge-info">SVP-C99 ✓</span>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>

          {/* Quick QR / Connection String Paste */}
          <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ fontWeight: 700, fontSize: 12, display: 'flex', alignItems: 'center', gap: 6 }}>
              <QrCode size={14} color="var(--accent)" /> 添加新节点（支持粘贴配对码 / 连接串）
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <input
                style={{ flex: 1, background: 'var(--bg-input)', border: '1px solid var(--border-subtle)', borderRadius: 6, padding: '6px 9px', fontSize: 12 }}
                value={pairRaw}
                onChange={(e) => setPairRaw(e.target.value)}
                placeholder="粘贴 tymp://pair?url=https://...&token=... 或 JSON 配对串"
              />
              <button type="button" className="btn btn-ghost-border" onClick={handleParsePair}>
                解析
              </button>
            </div>

            <div className="grid-2">
              <div className="field">
                <label>节点备注名</label>
                <input value={name} onChange={(e) => setName(e.target.value)} placeholder="如：家里台式机 / 公网 HTTPS" />
              </div>
              <div className="field">
                <label>服务器地址</label>
                <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder={`${DEFAULT_SERVER_URL} 或 https://music.example.com`} />
              </div>
            </div>

            <div className="grid-2">
              <div className="field">
                <label>鉴权方式</label>
                <select value={authInputKind} onChange={(e) => setAuthInputKind(e.target.value as typeof authInputKind)}>
                  <option value="account-login">账号登录（独立曲库）</option>
                  <option value="account-register">注册新账号（独立曲库）</option>
                  <option value="password">管理员密码（自动换取 Token）</option>
                  <option value="token">静态 API Token / 管理员令牌</option>
                  <option value="none">无密码（仅限私网/开发）</option>
                </select>
              </div>
              {(authInputKind === 'account-login' || authInputKind === 'account-register') ? (
                <div className="field">
                  <label>用户名</label>
                  <input
                    type="text"
                    autoCapitalize="none"
                    autoCorrect="off"
                    value={acctUser}
                    onChange={(e) => setAcctUser(e.target.value)}
                    placeholder="3–32 位字母/数字/_/-"
                  />
                </div>
              ) : authInputKind !== 'none' ? (
                <div className="field">
                  <label>{authInputKind === 'password' ? '管理员密码' : 'API Token'}</label>
                  <input
                    type="password"
                    value={authInput}
                    onChange={(e) => setAuthInput(e.target.value)}
                    placeholder={authInputKind === 'password' ? '输入服务端密码' : '粘贴 Bearer Token'}
                  />
                </div>
              ) : null}
            </div>

            {(authInputKind === 'account-login' || authInputKind === 'account-register') && (
              <div className="grid-2">
                <div className="field">
                  <label>密码</label>
                  <input
                    type="password"
                    value={authInput}
                    onChange={(e) => setAuthInput(e.target.value)}
                    placeholder={authInputKind === 'account-register' ? '至少 6 位密码' : '输入账号密码'}
                  />
                </div>
                {authInputKind === 'account-register' && (
                  <div className="field">
                    <label>AI 邀请码（选填）</label>
                    <input
                      type="password"
                      value={acctInvite}
                      onChange={(e) => setAcctInvite(e.target.value)}
                      placeholder="留空可基础联机；填入永久解锁 AI"
                    />
                  </div>
                )}
              </div>
            )}

            {(authInputKind === 'account-login' || authInputKind === 'account-register' || authInputKind === 'password') && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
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
                    保持登录（<strong>30 天</strong>免重复登录；取消勾选则仅本次运行有效）
                  </span>
                </label>
                {(authInputKind === 'account-login' || authInputKind === 'account-register') && (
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
                        if (!checked && url.trim()) {
                          void clearSavedCredential(normalizeServerUrl(url));
                        }
                      }}
                    />
                    <span>记住密码（{credentialStorageBackendLabel()}）</span>
                  </label>
                )}
              </div>
            )}

            <button
              type="button"
              className="btn btn-primary"
              style={{ alignSelf: 'flex-start', minHeight: 36 }}
              disabled={busy}
              onClick={() => void handleSaveProfile()}
            >
              <Plus size={14} /> {busy ? '连接测速中…' : '测试并保存节点'}
            </button>
          </div>

          {/* Security notice */}
          <div style={{ fontSize: 11, color: 'var(--text-muted)', display: 'flex', gap: 6, alignItems: 'flex-start', lineHeight: 1.45 }}>
            <Shield size={14} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>
              WebSocket 连接自动通过 <code>POST /api/v1/auth/ws-ticket</code> 换取 <strong>30 秒一次性短期票据</strong>，绝不在 URL 中暴露永久密码/Token。
              服务端需通过 <code>--allowed-origins capacitor://localhost,https://localhost</code> 放行移动端来源。
              {isPlainHttp && ' 当前选中节点使用局域网明文 HTTP：AudioWorklet 在部分浏览器可能受限，系统已自动平滑回退内置 WebAudio 合成器。'}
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
