import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  ExternalLink,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  APP_BUNDLE_VERSION,
  formatBytesCompact,
  type UpdateSourcePolicy,
} from '../platform/appUpdater';
import {
  hasNativeApkUpdater,
  hasNativeWebOtaUpdater,
  nativeCancelApkDownload,
  nativeDownloadAndApplyWebBundle,
  nativeDownloadAndInstallApk,
  nativeGetActiveBundleInfo,
  nativeInstallDownloadedApk,
  nativeOpenInstallPermissionSettings,
  nativeRollbackWebBundle,
  openExternalHttpsUrl,
  subscribeApkDownloadProgress,
  subscribeCapacitorAppStateChange,
  type ActiveWebBundleInfo,
  type ApkDownloadProgress,
} from '../platform/mobileBridge';
import { useStudioStore } from '../store/studioStore';
import { MarkdownView } from './MarkdownView';

function friendlyDownloadError(raw: string): string {
  if (/ERR_CANCELLED/i.test(raw)) return '已取消下载。';
  if (/ERR_HTML_RESPONSE|ERR_NOT_APK/i.test(raw)) {
    return '更新源返回了网页而非 APK 文件（可能是 Gitee 附件触发了登录校验或限流），请点击下方「浏览器打开下载」。';
  }
  if (/ERR_SHA256_MISMATCH/i.test(raw)) {
    return '下载的 APK SHA-256 校验失败，已自动清理临时文件以防篡改，请重试或前往浏览器核对发布页。';
  }
  if (/ERR_UNTRUSTED_URL|ERR_UNTRUSTED_REDIRECT|ERR_INSECURE_REDIRECT/i.test(raw)) {
    return '下载链接未通过 HTTPS 安全主机白名单校验，已拒绝下载。';
  }
  return raw || '下载失败，请重试或改用浏览器打开下载页。';
}

export const AppUpdateModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const result = useStudioStore((s) => s.appUpdateResult);
  const checking = useStudioStore((s) => s.appUpdateChecking);
  const prefs = useStudioStore((s) => s.appUpdatePrefs);
  const setAppUpdatePrefs = useStudioStore((s) => s.setAppUpdatePrefs);
  const checkAppUpdate = useStudioStore((s) => s.checkAppUpdate);
  const skipAppUpdateVersion = useStudioStore((s) => s.skipAppUpdateVersion);
  const showToast = useStudioStore((s) => s.showToast);

  const [downloading, setDownloading] = useState(false);
  const [progress, setProgress] = useState<ApkDownloadProgress | null>(null);
  const [downloadErr, setDownloadErr] = useState('');
  const [needPermission, setNeedPermission] = useState(false);
  const [pendingApkFile, setPendingApkFile] = useState<string | null>(null);
  const [verifiedSha, setVerifiedSha] = useState<{ sha256: string; verified: boolean } | null>(null);
  const [otaInfo, setOtaInfo] = useState<ActiveWebBundleInfo | null>(null);
  const openedPermSettingsRef = useRef(false);

  const nativeUpdater = hasNativeApkUpdater();
  const nativeWebOta = hasNativeWebOtaUpdater();

  useEffect(() => {
    if (!nativeWebOta) return;
    void nativeGetActiveBundleInfo().then(setOtaInfo);
  }, [nativeWebOta]);

  const canApplyWebOta = Boolean(
    nativeWebOta &&
      result?.webBundle?.url &&
      result.webBundle.sha256 &&
      (!result.webBundle.minNativeVersionCode ||
        (result.currentVersionCode ?? 0) >= result.webBundle.minNativeVersionCode)
  );

  const handleApplyWebOta = async () => {
    if (!result?.webBundle) return;
    setDownloading(true);
    setDownloadErr('');
    setProgress({ phase: 'connecting', downloaded: 0, total: result.webBundle.size ?? -1, percent: 0 });
    try {
      await nativeDownloadAndApplyWebBundle({
        url: result.webBundle.url,
        version: result.webBundle.version,
        expectedSha256: result.webBundle.sha256,
        minNativeVersionCode: result.webBundle.minNativeVersionCode,
      });
      showToast(`前端热更新 v${result.webBundle.version} 已校验并正在重载界面…`, 'success');
    } catch (ex) {
      setDownloadErr(friendlyDownloadError(ex instanceof Error ? ex.message : String(ex)));
    } finally {
      setDownloading(false);
    }
  };

  const handleRollbackOta = async () => {
    try {
      await nativeRollbackWebBundle();
      showToast('已回滚至 APK 内置前端包，正在重载…', 'info');
    } catch (ex) {
      showToast(`回滚失败: ${ex instanceof Error ? ex.message : String(ex)}`, 'danger');
    }
  };

  // Trigger initial check when opened with no cached result
  useEffect(() => {
    if (!result && !checking) {
      void checkAppUpdate({ manual: true, openModalOnUpdate: false });
    }
  }, [result, checking, checkAppUpdate]);

  // Listen for native APK download progress events (safe sync/async Capacitor listener)
  useEffect(() => {
    if (!nativeUpdater) return;
    return subscribeApkDownloadProgress((ev) => {
      setProgress(ev);
    });
  }, [nativeUpdater]);

  // If user went to Android Settings to grant "Allow from this source", auto-resume install on return
  useEffect(() => {
    if (!needPermission || !pendingApkFile) return;
    return subscribeCapacitorAppStateChange((st) => {
      if (!st.isActive || !openedPermSettingsRef.current) return;
      openedPermSettingsRef.current = false;
      void nativeInstallDownloadedApk(pendingApkFile)
        .then((status) => {
          if (status === 'installer_launched') {
            setNeedPermission(false);
            showToast('已调起 Android 系统安装器', 'success');
          }
        })
        .catch(() => {});
    });
  }, [needPermission, pendingApkFile, showToast]);

  const handleOpenBrowser = async (url?: string | null) => {
    const target = url || result?.apkUrl || result?.releasePageUrl;
    if (!target) return;
    try {
      await openExternalHttpsUrl(target);
    } catch (e) {
      showToast(e instanceof Error ? e.message : '无法打开浏览器', 'danger');
    }
  };

  const handleDownloadAndInstall = async () => {
    if (!result?.apkUrl) {
      await handleOpenBrowser(result?.releasePageUrl);
      return;
    }
    setDownloading(true);
    setDownloadErr('');
    setNeedPermission(false);
    setVerifiedSha(null);
    setProgress({ phase: 'connecting', downloaded: 0, total: result.apkSize ?? -1, percent: 0 });
    try {
      const res = await nativeDownloadAndInstallApk({
        url: result.apkUrl,
        version: result.latestVersion || result.releaseTag || 'latest',
        expectedSha256: result.expectedSha256 || undefined,
      });
      setVerifiedSha({ sha256: res.sha256, verified: res.sha256Verified });
      setPendingApkFile(res.fileName);
      if (res.status === 'need_install_permission') {
        setNeedPermission(true);
        showToast('APK 已下载并校验完成，请先开启「允许安装未知应用」权限', 'warn');
      } else {
        showToast(
          res.sha256Verified
            ? 'SHA-256 校验通过，已调起 Android 系统安装器'
            : '下载完成，已调起 Android 系统安装器',
          'success'
        );
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setDownloadErr(friendlyDownloadError(msg));
    } finally {
      setDownloading(false);
    }
  };

  const handleCancelDownload = async () => {
    await nativeCancelApkDownload();
    setDownloading(false);
    setProgress(null);
  };

  const handleGrantPermission = async () => {
    openedPermSettingsRef.current = true;
    try {
      await nativeOpenInstallPermissionSettings();
    } catch (e) {
      openedPermSettingsRef.current = false;
      showToast(e instanceof Error ? e.message : '无法打开系统安装权限页', 'danger');
    }
  };

  const handleResumeInstall = async () => {
    if (!pendingApkFile) return;
    try {
      const status = await nativeInstallDownloadedApk(pendingApkFile);
      if (status === 'installer_launched') {
        setNeedPermission(false);
        showToast('已调起 Android 系统安装器', 'success');
      } else {
        showToast('系统尚未授予「允许安装未知应用」权限，请先前往开启', 'warn');
      }
    } catch (e) {
      setDownloadErr(e instanceof Error ? e.message : String(e));
    }
  };

  const handlePolicyChange = (policy: UpdateSourcePolicy) => {
    setAppUpdatePrefs({ sourcePolicy: policy });
    setDownloadErr('');
    setNeedPermission(false);
    setPendingApkFile(null);
    setVerifiedSha(null);
    void checkAppUpdate({ manual: true, openModalOnUpdate: false });
  };

  const currentVer = result?.currentVersion || APP_BUNDLE_VERSION;
  const sourceLabel =
    result?.source === 'server'
      ? '官方服务器 (xingxu-fz.fun)'
      : result?.source === 'github'
        ? result.fallbackUsed
          ? 'GitHub（自动回退）'
          : 'GitHub'
        : result?.fallbackUsed
          ? 'Gitee（服务器不可达自动回退）'
          : 'Gitee';

  const progressPhaseText = (() => {
    if (!progress) return '准备下载…';
    if (progress.phase === 'connecting') return '正在连接下载服务器…';
    if (progress.phase === 'verifying') return '正在校验 APK 与 SHA-256 摘要…';
    if (progress.phase === 'downloading') {
      const dl = formatBytesCompact(progress.downloaded);
      const tot = progress.total > 0 ? formatBytesCompact(progress.total) : '';
      return tot
        ? `正在下载 APK… ${dl} / ${tot}（${Math.max(0, progress.percent)}%）`
        : `正在下载 APK… 已下载 ${dl}`;
    }
    return '下载处理中…';
  })();

  return (
    <div
      className="modal-backdrop"
      onMouseDown={() => {
        if (!downloading) onClose();
      }}
      style={{ zIndex: 1080 }}
      data-testid="app-update-modal"
    >
      <div
        className="modal-card"
        style={{ width: 'min(540px, 94vw)' }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 700, fontSize: 14 }}>
            <Download size={15} color="var(--accent)" />
            <span>应用版本与更新检测</span>
            <span className="badge badge-info">
              v{currentVer}
              {result?.currentVersionCode ? ` (#${result.currentVersionCode})` : ''}
            </span>
          </div>
          <button
            className="btn btn-icon"
            onClick={onClose}
            disabled={downloading}
            title={downloading ? '下载中，请先取消下载' : '关闭'}
          >
            <X size={15} />
          </button>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {/* Source Policy & Manual Re-check Bar */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              flexWrap: 'wrap',
              padding: '8px 10px',
              borderRadius: 8,
              background: 'var(--bg-panel-alt)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <span style={{ fontSize: 11.5, color: 'var(--text-secondary)', fontWeight: 600 }}>更新源</span>
            <select
              value={prefs.sourcePolicy}
              disabled={checking || downloading}
              onChange={(e) => handlePolicyChange(e.target.value as UpdateSourcePolicy)}
              data-testid="update-source-select"
              style={{ flex: 1, minWidth: 180, fontSize: 12 }}
            >
              <option value="server-first">官方服务器优先（自动回退 Gitee / GitHub）</option>
              <option value="server-only">仅官方服务器（https://xingxu-fz.fun）</option>
              <option value="gitee-first">Gitee 优先（不可达自动回退 GitHub）</option>
              <option value="gitee-only">仅 Gitee 源</option>
              <option value="github-only">仅 GitHub 源</option>
            </select>
            <button
              type="button"
              className="btn btn-sm btn-ghost-border"
              disabled={checking || downloading}
              onClick={() => {
                setDownloadErr('');
                setNeedPermission(false);
                setPendingApkFile(null);
                setVerifiedSha(null);
                void checkAppUpdate({ manual: true, openModalOnUpdate: false });
              }}
              data-testid="update-recheck-btn"
            >
              <RefreshCw size={12} className={checking ? 'spin' : ''} />
              {checking ? '检测中…' : '立即检测'}
            </button>
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={prefs.autoCheckOnLaunch}
              onChange={(e) => setAppUpdatePrefs({ autoCheckOnLaunch: e.target.checked })}
              data-testid="update-autocheck-toggle"
            />
            <span>启动 APK 时自动静默检测新版本（每 12 小时一次，默认官方服务器源）</span>
          </label>

          {/* Status Body */}
          {checking && !result && (
            <div style={{ padding: '20px 0', textAlign: 'center', fontSize: 12.5, color: 'var(--text-muted)' }}>
              正在连接更新源检测最新版本…
            </div>
          )}

          {result?.status === 'update-available' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 8,
                  background: 'var(--accent-soft)',
                  border: '1px solid var(--accent)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ fontWeight: 700, fontSize: 13.5, display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span>发现新版本：v{result.latestVersion}</span>
                    <span className="badge badge-accent">{sourceLabel}</span>
                  </div>
                  {result.publishedAt && (
                    <span style={{ fontSize: 11, color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
                      {result.publishedAt.slice(0, 10)}
                    </span>
                  )}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 11.5, color: 'var(--text-secondary)' }}>
                  {result.apkName ? (
                    <>
                      <code style={{ fontFamily: 'var(--font-mono)' }}>{result.apkName}</code>
                      {result.apkSize ? <span>· {formatBytesCompact(result.apkSize)}</span> : null}
                    </>
                  ) : (
                    <span>该 Release 未附带 .apk 文件，请点击「浏览器打开」查看发行页。</span>
                  )}
                  {result.expectedSha256 && (
                    <span className="badge badge-success" style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                      <ShieldCheck size={11} /> 含 SHA-256 校验
                    </span>
                  )}
                </div>
              </div>

              {result.releaseNotes.trim() && (
                <div
                  style={{
                    maxHeight: 200,
                    overflowY: 'auto',
                    padding: '10px 12px',
                    borderRadius: 8,
                    background: 'var(--bg-panel-alt)',
                    border: '1px solid var(--border-subtle)',
                    fontSize: 12,
                  }}
                >
                  <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 6 }}>
                    更新说明 · {result.releaseName || result.releaseTag}
                  </div>
                  <MarkdownView text={result.releaseNotes} />
                </div>
              )}

              {/* Live APK Download Progress */}
              {downloading && progress && (
                <div
                  style={{
                    padding: '10px 12px',
                    borderRadius: 8,
                    background: 'var(--bg-panel-alt)',
                    border: '1px solid var(--border-subtle)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12 }}>
                    <span>{progressPhaseText}</span>
                    <button type="button" className="btn btn-sm btn-ghost-border" onClick={() => void handleCancelDownload()}>
                      取消下载
                    </button>
                  </div>
                  <div style={{ height: 6, borderRadius: 99, background: 'var(--bg-input)', overflow: 'hidden' }}>
                    <div
                      style={{
                        height: '100%',
                        width: `${progress.percent >= 0 ? Math.min(100, Math.max(4, progress.percent)) : 35}%`,
                        background: 'var(--accent)',
                        transition: 'width 140ms ease-out',
                      }}
                    />
                  </div>
                </div>
              )}

              {/* Verified SHA-256 summary after download */}
              {verifiedSha && !downloading && (
                <div
                  style={{
                    fontSize: 11,
                    fontFamily: 'var(--font-mono)',
                    color: 'var(--text-secondary)',
                    padding: '6px 10px',
                    borderRadius: 6,
                    background: 'var(--bg-panel-alt)',
                    border: '1px solid var(--border-subtle)',
                    wordBreak: 'break-all',
                  }}
                >
                  {verifiedSha.verified ? '✓ SHA-256 校验通过：' : 'APK SHA-256：'}
                  {verifiedSha.sha256}
                </div>
              )}

              {/* Android 8+ Unknown-Sources Permission Guidance */}
              {needPermission && (
                <div
                  style={{
                    padding: '10px 12px',
                    borderRadius: 8,
                    background: 'var(--warn-soft, rgba(245, 158, 11, 0.14))',
                    border: '1px solid var(--warn)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    fontSize: 12,
                  }}
                >
                  <div style={{ fontWeight: 600 }}>
                    APK 已下载并校验完毕，首次应用内安装需授予 Android「允许来自此来源的应用」权限。
                  </div>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button type="button" className="btn btn-sm btn-primary" onClick={() => void handleGrantPermission()}>
                      前往系统授权
                    </button>
                    <button type="button" className="btn btn-sm btn-ghost-border" onClick={() => void handleResumeInstall()}>
                      已授权，立即安装
                    </button>
                  </div>
                </div>
              )}

              {/* Download Error + Browser Fallback */}
              {downloadErr && (
                <div
                  style={{
                    padding: '10px 12px',
                    borderRadius: 8,
                    background: 'var(--danger-soft)',
                    border: '1px solid var(--danger)',
                    color: 'var(--danger)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    fontSize: 12,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6 }}>
                    <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
                    <span>{downloadErr}</span>
                  </div>
                  <div>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost-border"
                      onClick={() => void handleOpenBrowser(result.apkUrl || result.releasePageUrl)}
                    >
                      <ExternalLink size={12} /> 改用浏览器打开下载
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {result?.status === 'up-to-date' && (
            <div
              style={{
                padding: '12px 14px',
                borderRadius: 8,
                background: 'var(--bg-panel-alt)',
                border: '1px solid var(--border-subtle)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
                <CheckCircle2 size={16} color="var(--success, #22c55e)" />
                <div>
                  <div style={{ fontWeight: 600 }}>当前已是最新版本（v{result.currentVersion}）</div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
                    更新源：{sourceLabel} · 远端最新：{result.releaseTag || `v${result.latestVersion}`}
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-ghost-border"
                onClick={() => void handleOpenBrowser(result.releasePageUrl)}
              >
                <ExternalLink size={12} /> 查看发行页
              </button>
            </div>
          )}

          {(result?.status === 'no-release' || result?.status === 'error') && (
            <div
              style={{
                padding: '12px 14px',
                borderRadius: 8,
                background: result.status === 'error' ? 'var(--danger-soft)' : 'var(--bg-panel-alt)',
                border: `1px solid ${result.status === 'error' ? 'var(--danger)' : 'var(--border-subtle)'}`,
                color: result.status === 'error' ? 'var(--danger)' : 'var(--text-secondary)',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                fontSize: 12,
                lineHeight: 1.55,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6 }}>
                <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
                <span>{result.errorMessage}</span>
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost-border"
                  onClick={() => void handleOpenBrowser(result.releasePageUrl)}
                >
                  <ExternalLink size={12} /> 浏览器打开 Release 页
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="modal-footer" style={{ flexWrap: 'wrap', gap: 6 }}>
          {result?.status === 'update-available' && result.latestVersion && !downloading && (
            <button
              type="button"
              className="btn btn-ghost-border"
              onClick={() => {
                skipAppUpdateVersion(result.latestVersion!);
                showToast(`已跳过 v${result.latestVersion} 提醒（手动检查仍可更新）`, 'info');
                onClose();
              }}
            >
              跳过此版本
            </button>
          )}
          <div style={{ flex: 1 }} />
          {otaInfo?.isOtaActive && !downloading && (
            <button
              type="button"
              className="btn btn-ghost-border"
              onClick={() => void handleRollbackOta()}
              title={`当前运行 OTA 热更新 v${otaInfo.activeVersion}，点击可一键恢复内置前端包`}
            >
              恢复内置前端
            </button>
          )}
          {result?.status === 'update-available' && canApplyWebOta && !downloading && (
            <button
              type="button"
              className="btn btn-success"
              onClick={() => void handleApplyWebOta()}
              data-testid="update-web-ota-btn"
              title="仅下载 ~1.5 MB 前端热更新包，SHA-256 验签后免重装 APK 立即生效"
            >
              ⚡ 极速热更新 {result.webBundle?.size ? `(${formatBytesCompact(result.webBundle.size)})` : '(~1.5 MB)'}
            </button>
          )}
          {result?.status === 'update-available' && (
            <button
              type="button"
              className="btn btn-ghost-border"
              disabled={downloading}
              onClick={() => void handleOpenBrowser(result.apkUrl || result.releasePageUrl)}
              data-testid="update-open-browser-btn"
            >
              <ExternalLink size={13} /> 浏览器打开
            </button>
          )}
          <button type="button" className="btn" disabled={downloading} onClick={onClose}>
            {result?.status === 'update-available' ? '稍后再说' : '关闭'}
          </button>
          {result?.status === 'update-available' && (
            nativeUpdater && result.apkUrl ? (
              pendingApkFile && !downloading ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void handleResumeInstall()}
                  data-testid="update-install-now-btn"
                >
                  <Download size={13} /> 立即安装已下载 APK
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={downloading}
                  onClick={() => void handleDownloadAndInstall()}
                  data-testid="update-download-install-btn"
                >
                  <Download size={13} /> {downloading ? '下载中…' : '立即下载并安装'}
                </button>
              )
            ) : (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleOpenBrowser(result.apkUrl || result.releasePageUrl)}
              >
                <ExternalLink size={13} /> 前往下载更新
              </button>
            )
          )}
        </div>
      </div>
    </div>
  );
};
