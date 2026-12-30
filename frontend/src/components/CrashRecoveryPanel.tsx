import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  APP_BUNDLE_VERSION,
  checkForAppUpdate,
  formatBytesCompact,
  GITHUB_OWNER,
  GITHUB_REPO,
  GITEE_OWNER,
  loadUpdatePrefs,
  saveUpdatePrefs,
  type UpdateCheckResult,
  type UpdateSourcePolicy,
} from '../platform/appUpdater';
import {
  hasNativeApkUpdater,
  hasNativeWebOtaUpdater,
  nativeCancelApkDownload,
  nativeDownloadAndApplyWebBundle,
  nativeDownloadAndInstallApk,
  nativeInstallDownloadedApk,
  nativeOpenInstallPermissionSettings,
  nativeRollbackWebBundle,
  openExternalHttpsUrl,
  subscribeApkDownloadProgress,
  subscribeCapacitorAppStateChange,
  type ApkDownloadProgress,
} from '../platform/mobileBridge';
import {
  desktopCancelUpdateDownload,
  desktopDownloadUpdate,
  desktopLaunchInstaller,
  desktopRevealDownloadedUpdate,
  isDesktopUpdateSupported,
  subscribeDesktopUpdateProgress,
} from '../platform/desktopUpdaterBridge';

const FALLBACK_GITEE_RELEASES = `https://gitee.com/${GITEE_OWNER}/tymp-studio/releases`;
const FALLBACK_GITHUB_RELEASES = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases`;

function formatSourceLabel(src: UpdateCheckResult['source'], fallbackUsed: boolean): string {
  const base = src === 'server' ? '官方服务器' : src === 'gitee' ? 'Gitee' : 'GitHub';
  return fallbackUsed ? `${base}（自动回退）` : base;
}

function friendlyDownloadError(raw: string): string {
  if (/ERR_CANCELLED/i.test(raw)) return '已取消下载。';
  if (/ERR_HTML_RESPONSE|ERR_NOT_APK/i.test(raw)) {
    return '更新源返回了网页而非 APK 文件，请点击下方「浏览器打开下载」。';
  }
  if (/ERR_SHA256_MISMATCH/i.test(raw)) {
    return '下载的 APK SHA-256 校验失败，已清理临时文件，请重试或前往发布页下载。';
  }
  if (/ERR_UNTRUSTED_URL|ERR_UNTRUSTED_REDIRECT|ERR_INSECURE_REDIRECT/i.test(raw)) {
    return '下载链接未通过安全主机校验，已拒绝下载。';
  }
  return raw || '下载失败，请重试或改用浏览器打开下载页。';
}

export interface CrashRecoveryPanelProps {
  error: Error;
  onRecover: () => void;
}

/**
 * Self-contained crash recovery & emergency app updater.
 * Deliberately imports ZERO store/editor/canvas modules so users can ALWAYS check for,
 * download, and install hotfix releases even when the main UI crashes on startup.
 */
export const CrashRecoveryPanel: React.FC<CrashRecoveryPanelProps> = ({ error, onRecover }) => {
  const [policy, setPolicy] = useState<UpdateSourcePolicy>(() => {
    try {
      return loadUpdatePrefs().sourcePolicy;
    } catch {
      return 'server-first';
    }
  });
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<UpdateCheckResult | null>(null);
  const [checkErr, setCheckErr] = useState('');

  const [downloading, setDownloading] = useState(false);
  const [progress, setProgress] = useState<ApkDownloadProgress | null>(null);
  const [downloadErr, setDownloadErr] = useState('');
  const [needPermission, setNeedPermission] = useState(false);
  const [pendingApkFile, setPendingApkFile] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState('');
  const [copied, setCopied] = useState(false);

  const openedPermSettingsRef = useRef(false);
  const mountedRef = useRef(true);
  const nativeUpdater = (() => {
    try {
      return hasNativeApkUpdater();
    } catch {
      return false;
    }
  })();
  const nativeWebOta = (() => {
    try {
      return hasNativeWebOtaUpdater();
    } catch {
      return false;
    }
  })();
  const desktopUpdater = (() => {
    try {
      return isDesktopUpdateSupported();
    } catch {
      return false;
    }
  })();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runCheck = useCallback(async (overridePolicy?: UpdateSourcePolicy) => {
    const activePolicy = overridePolicy ?? policy;
    setChecking(true);
    setCheckErr('');
    setStatusNote('');
    try {
      const res = await checkForAppUpdate({
        policy: activePolicy,
        recordTimestamp: false,
      });
      if (!mountedRef.current) return;
      setResult(res);
    } catch (e) {
      if (!mountedRef.current) return;
      setCheckErr(e instanceof Error ? e.message : String(e));
    } finally {
      if (mountedRef.current) setChecking(false);
    }
  }, [policy]);

  // Automatically probe for a hotfix release when landing on the crash screen while online
  useEffect(() => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    void runCheck();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!nativeUpdater && !desktopUpdater) return;
    try {
      if (desktopUpdater) {
        return subscribeDesktopUpdateProgress((ev) => {
          if (mountedRef.current && (ev.phase === 'connecting' || ev.phase === 'downloading' || ev.phase === 'verifying' || ev.phase === 'ready')) {
            setProgress({ phase: ev.phase, downloaded: ev.downloaded, total: ev.total, percent: ev.percent });
          }
        });
      }
      return subscribeApkDownloadProgress((ev) => {
        if (mountedRef.current) setProgress(ev);
      });
    } catch {
      return undefined;
    }
  }, [nativeUpdater, desktopUpdater]);

  useEffect(() => {
    if (!needPermission || !pendingApkFile) return;
    try {
      return subscribeCapacitorAppStateChange((st) => {
        if (!st?.isActive || !openedPermSettingsRef.current) return;
        openedPermSettingsRef.current = false;
        void nativeInstallDownloadedApk(pendingApkFile)
          .then((status) => {
            if (!mountedRef.current) return;
            if (status === 'installer_launched') {
              setNeedPermission(false);
              setStatusNote('已调起 Android 系统安装器，请按提示完成升级。');
            }
          })
          .catch(() => {});
      });
    } catch {
      return undefined;
    }
  }, [needPermission, pendingApkFile]);

  const handleOpenExternal = async (url?: string | null) => {
    const target =
      url ||
      (desktopUpdater ? result?.windowsUrl : result?.apkUrl) ||
      result?.releasePageUrl ||
      FALLBACK_GITEE_RELEASES;
    try {
      await openExternalHttpsUrl(target);
    } catch {
      try {
        window.open(target, '_blank', 'noopener,noreferrer');
      } catch {
        setDownloadErr(`无法自动打开链接，请手动访问：${target}`);
      }
    }
  };

  const handleDownloadAndInstall = async () => {
    if (desktopUpdater) {
      if (!result?.windowsUrl) {
        await handleOpenExternal(result?.releasePageUrl || FALLBACK_GITEE_RELEASES);
        return;
      }
      setDownloading(true);
      setDownloadErr('');
      setStatusNote('');
      setProgress({ phase: 'connecting', downloaded: 0, total: result.windowsSize ?? -1, percent: 0 });
      try {
        const res = await desktopDownloadUpdate({
          url: result.windowsUrl,
          version: result.latestVersion || result.releaseTag || 'latest',
          fileName: result.windowsName || undefined,
          expectedSha256: result.windowsExpectedSha256 || undefined,
        });
        if (!mountedRef.current) return;
        if (res.kind === 'installer') {
          await desktopLaunchInstaller({ fileName: res.fileName, silent: false, quitAfterLaunch: true });
          setStatusNote('安装包校验通过，已启动 Windows 安装程序，当前窗口即将关闭。');
        } else {
          await desktopRevealDownloadedUpdate(res.fileName);
          setStatusNote('便携版修复包已下载并校验完成，已在资源管理器中为您打开所在目录。');
        }
      } catch (e) {
        if (!mountedRef.current) return;
        setDownloadErr(friendlyDownloadError(e instanceof Error ? e.message : String(e)));
      } finally {
        if (mountedRef.current) setDownloading(false);
      }
      return;
    }
    if (!result?.apkUrl) {
      await handleOpenExternal(result?.releasePageUrl || FALLBACK_GITEE_RELEASES);
      return;
    }
    setDownloading(true);
    setDownloadErr('');
    setStatusNote('');
    setNeedPermission(false);
    setProgress({ phase: 'connecting', downloaded: 0, total: result.apkSize ?? -1, percent: 0 });
    try {
      const res = await nativeDownloadAndInstallApk({
        url: result.apkUrl,
        version: result.latestVersion || result.releaseTag || 'latest',
        expectedSha256: result.expectedSha256 || undefined,
      });
      if (!mountedRef.current) return;
      if (res.status === 'installer_launched') {
        setStatusNote('安装包校验通过，已调起 Android 系统安装器。');
      } else if (res.status === 'need_install_permission') {
        setNeedPermission(true);
        setPendingApkFile(res.fileName || null);
        setStatusNote('请授予「允许安装未知应用」权限，返回本应用后将自动继续安装。');
      }
    } catch (e) {
      if (!mountedRef.current) return;
      const msg = e instanceof Error ? e.message : String(e);
      setDownloadErr(friendlyDownloadError(msg));
    } finally {
      if (mountedRef.current) setDownloading(false);
    }
  };

  const handleCancelDownload = async () => {
    try {
      if (desktopUpdater) await desktopCancelUpdateDownload();
      else await nativeCancelApkDownload();
    } catch {
      /* ignore */
    }
    if (mountedRef.current) setDownloading(false);
  };

  const handleOpenPermissionSettings = async () => {
    openedPermSettingsRef.current = true;
    try {
      await nativeOpenInstallPermissionSettings();
    } catch {
      setDownloadErr('无法打开系统权限设置，请在系统设置中允许本应用安装未知应用。');
    }
  };

  const handleClearSwAndReload = async () => {
    try {
      if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map((r) => r.unregister().catch(() => false)));
      }
      if (typeof caches !== 'undefined') {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k).catch(() => false)));
      }
    } catch {
      /* ignore */
    }
    try {
      window.location.reload();
    } catch {
      onRecover();
    }
  };

  const handleCopyError = async () => {
    const payload = `Tymp Studio v${APP_BUNDLE_VERSION}\n${error.message}\n${error.stack || ''}`;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(payload);
        setCopied(true);
        window.setTimeout(() => {
          if (mountedRef.current) setCopied(false);
        }, 2000);
      }
    } catch {
      /* ignore */
    }
  };

  const handlePolicyChange = (next: UpdateSourcePolicy) => {
    setPolicy(next);
    try {
      saveUpdatePrefs({ sourcePolicy: next });
    } catch {
      /* ignore */
    }
    void runCheck(next);
  };

  const pct = progress && progress.percent >= 0 ? Math.min(100, Math.max(0, Math.round(progress.percent))) : null;

  return (
    <div
      data-testid="crash-recovery-panel"
      style={{
        padding: 'max(24px, env(safe-area-inset-top, 24px)) 16px max(24px, env(safe-area-inset-bottom, 24px)) 16px',
        color: 'var(--text-primary, #e5e7eb)',
        background: 'var(--bg-frame, #0f1117)',
        minHeight: '100%',
        height: '100%',
        overflowY: 'auto',
        boxSizing: 'border-box',
        display: 'flex',
        flexDirection: 'column',
        gap: 14,
        fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <h2 style={{ margin: 0, fontSize: 18, color: 'var(--danger, #f87171)' }}>
          ⚠ Tymp Studio 界面渲染异常
        </h2>
        <span
          style={{
            fontSize: 12,
            padding: '2px 8px',
            borderRadius: 999,
            background: 'var(--bg-input, #1f2430)',
            border: '1px solid var(--border-subtle, #334155)',
            color: 'var(--text-secondary, #cbd5e1)',
          }}
        >
          当前版本 v{APP_BUNDLE_VERSION}
        </span>
      </div>

      {/* Standalone Emergency Update Card (zero store dependency) */}
      <div
        data-testid="crash-updater-card"
        style={{
          padding: 14,
          borderRadius: 10,
          background: 'var(--bg-panel, #161b26)',
          border: '1px solid var(--border-strong, #334155)',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <strong style={{ fontSize: 14 }}>应急检查更新（独立于主界面运行）</strong>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <select
              aria-label="更新源策略"
              value={policy}
              disabled={checking || downloading}
              onChange={(e) => handlePolicyChange(e.target.value as UpdateSourcePolicy)}
              style={{
                height: 30,
                fontSize: 12,
                padding: '0 8px',
                borderRadius: 6,
                background: 'var(--bg-input, #1f2430)',
                color: 'var(--text-primary, #e5e7eb)',
                border: '1px solid var(--border-subtle, #475569)',
              }}
            >
              <option value="server-first">官方服务器优先</option>
              <option value="gitee-first">Gitee 优先</option>
              <option value="github-only">仅 GitHub</option>
            </select>
            <button
              type="button"
              className="btn btn-primary"
              disabled={checking || downloading}
              onClick={() => void runCheck()}
              style={{
                height: 30,
                padding: '0 12px',
                fontSize: 12.5,
                borderRadius: 6,
                cursor: checking ? 'wait' : 'pointer',
              }}
            >
              {checking ? '检测中…' : '检查更新'}
            </button>
            {nativeWebOta && (
              <button
                type="button"
                className="btn btn-ghost-border"
                disabled={downloading}
                onClick={() => {
                  setStatusNote('正在恢复 APK 内置前端包并重载…');
                  void nativeRollbackWebBundle().catch((e) =>
                    setDownloadErr(e instanceof Error ? e.message : String(e))
                  );
                }}
                style={{ height: 30, padding: '0 10px', fontSize: 12, borderRadius: 6 }}
              >
                恢复内置前端包
              </button>
            )}
          </div>
        </div>

        {checking && (
          <div style={{ fontSize: 12.5, color: 'var(--text-secondary, #94a3b8)' }}>
            正在连接更新源检测是否存在修复版本…
          </div>
        )}

        {!checking && checkErr && (
          <div style={{ fontSize: 12.5, color: 'var(--danger, #f87171)' }}>
            更新检测出错：{checkErr}
          </div>
        )}

        {!checking && result?.status === 'update-available' && (
          <div
            data-testid="crash-update-available"
            style={{
              padding: 10,
              borderRadius: 8,
              background: 'rgba(34, 197, 94, 0.1)',
              border: '1px solid rgba(34, 197, 94, 0.45)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6, fontSize: 13 }}>
              <strong>
                发现新版本 v{result.latestVersion || result.releaseTag}
              </strong>
              <span style={{ fontSize: 11.5, color: 'var(--text-secondary, #cbd5e1)' }}>
                源：{formatSourceLabel(result.source, result.fallbackUsed)}
                {(desktopUpdater ? result.windowsSize : result.apkSize)
                  ? ` · ${formatBytesCompact(desktopUpdater ? result.windowsSize : result.apkSize)}`
                  : ''}
              </span>
            </div>
            {result.releaseNotes && (
              <pre
                style={{
                  margin: 0,
                  maxHeight: 110,
                  overflow: 'auto',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  fontSize: 11.5,
                  lineHeight: 1.45,
                  padding: 8,
                  borderRadius: 6,
                  background: 'var(--bg-input, #1f2430)',
                  color: 'var(--text-secondary, #cbd5e1)',
                }}
              >
                {result.releaseNotes.slice(0, 1000)}
              </pre>
            )}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {nativeWebOta &&
                result.webBundle?.url &&
                result.webBundle.sha256 &&
                (!result.webBundle.minNativeVersionCode ||
                  (result.currentVersionCode ?? 0) >= result.webBundle.minNativeVersionCode) && (
                <button
                  type="button"
                  className="btn btn-success"
                  disabled={downloading}
                  onClick={async () => {
                    setDownloading(true);
                    setDownloadErr('');
                    setStatusNote('正在拉取前端热修复包并校验 SHA-256…');
                    try {
                      await nativeDownloadAndApplyWebBundle({
                        url: result.webBundle!.url,
                        version: result.webBundle!.version,
                        expectedSha256: result.webBundle!.sha256,
                        minNativeVersionCode: result.webBundle!.minNativeVersionCode,
                      });
                    } catch (ex) {
                      setDownloadErr(friendlyDownloadError(ex instanceof Error ? ex.message : String(ex)));
                    } finally {
                      setDownloading(false);
                    }
                  }}
                  style={{ height: 34, padding: '0 14px', fontSize: 13, borderRadius: 6 }}
                >
                  ⚡ 拉取前端热修复 {result.webBundle.size ? `(${formatBytesCompact(result.webBundle.size)})` : '(~1.5 MB)'}
                </button>
              )}
              {(desktopUpdater && result.windowsUrl) || (nativeUpdater && result.apkUrl) ? (
                <>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={downloading}
                    onClick={() => void handleDownloadAndInstall()}
                    style={{ height: 34, padding: '0 14px', fontSize: 13, borderRadius: 6 }}
                  >
                    {downloading
                      ? '下载中…'
                      : desktopUpdater
                        ? result.windowsKind === 'installer'
                          ? '⬇ 下载并安装修复版 (.exe)'
                          : '⬇ 下载修复版便携包 (.zip)'
                        : '⬇ 下载并安装修复版 APK'}
                  </button>
                  {downloading && (
                    <button
                      type="button"
                      className="btn btn-ghost-border"
                      onClick={() => void handleCancelDownload()}
                      style={{ height: 34, padding: '0 12px', fontSize: 12.5, borderRadius: 6 }}
                    >
                      取消下载
                    </button>
                  )}
                </>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() =>
                    void handleOpenExternal((desktopUpdater ? result.windowsUrl : result.apkUrl) || result.releasePageUrl)
                  }
                  style={{ height: 34, padding: '0 14px', fontSize: 13, borderRadius: 6 }}
                >
                  ↗ 前往下载修复版
                </button>
              )}
              <button
                type="button"
                className="btn btn-ghost-border"
                onClick={() =>
                  void handleOpenExternal((desktopUpdater ? result.windowsUrl : result.apkUrl) || result.releasePageUrl)
                }
                style={{ height: 34, padding: '0 12px', fontSize: 12.5, borderRadius: 6 }}
              >
                浏览器打开下载
              </button>
            </div>
          </div>
        )}

        {!checking && result?.status === 'up-to-date' && (
          <div style={{ fontSize: 12.5, color: 'var(--success, #4ade80)' }}>
            ✓ 当前 v{result.currentVersion} 已是所选更新源最新版本（源：{formatSourceLabel(result.source, result.fallbackUsed)}）。
          </div>
        )}

        {!checking && (result?.status === 'error' || result?.status === 'no-release') && (
          <div style={{ fontSize: 12.5, color: 'var(--warn, #fbbf24)' }}>
            {result.errorMessage || '暂未获取到最新发行版，请切换更新源或使用下方直达链接。'}
          </div>
        )}

        {downloading && progress && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span>
                {progress.phase === 'verifying'
                  ? '正在校验 APK SHA-256…'
                  : progress.phase === 'ready'
                    ? '正在调起系统安装器…'
                    : '正在下载安装包…'}
              </span>
              <span>
                {pct !== null ? `${pct}%` : ''}
                {progress.downloaded > 0
                  ? ` (${formatBytesCompact(progress.downloaded)}${progress.total > 0 ? ` / ${formatBytesCompact(progress.total)}` : ''})`
                  : ''}
              </span>
            </div>
            <div style={{ height: 6, borderRadius: 4, background: 'var(--bg-input, #1f2430)', overflow: 'hidden' }}>
              <div
                style={{
                  width: `${pct ?? 25}%`,
                  height: '100%',
                  background: 'var(--accent, #3b82f6)',
                  transition: 'width 120ms linear',
                }}
              />
            </div>
          </div>
        )}

        {needPermission && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
            <span style={{ color: 'var(--warn, #fbbf24)' }}>需要「允许安装未知应用」权限</span>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void handleOpenPermissionSettings()}
              style={{ height: 28, padding: '0 10px', fontSize: 12, borderRadius: 6 }}
            >
              前往系统授权
            </button>
          </div>
        )}

        {statusNote && <div style={{ fontSize: 12, color: 'var(--success, #4ade80)' }}>{statusNote}</div>}
        {downloadErr && <div style={{ fontSize: 12, color: 'var(--danger, #f87171)' }}>{downloadErr}</div>}

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 10,
            paddingTop: 6,
            borderTop: '1px solid var(--border-subtle, #283044)',
            fontSize: 12,
            color: 'var(--text-secondary, #94a3b8)',
          }}
        >
          <span>直达发行页：</span>
          <a
            href={FALLBACK_GITEE_RELEASES}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => {
              if (nativeUpdater) {
                e.preventDefault();
                void handleOpenExternal(FALLBACK_GITEE_RELEASES);
              }
            }}
            style={{ color: 'var(--accent, #60a5fa)', textDecoration: 'underline' }}
          >
            Gitee Releases
          </a>
          <a
            href={FALLBACK_GITHUB_RELEASES}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => {
              if (nativeUpdater) {
                e.preventDefault();
                void handleOpenExternal(FALLBACK_GITHUB_RELEASES);
              }
            }}
            style={{ color: 'var(--accent, #60a5fa)', textDecoration: 'underline' }}
          >
            GitHub Releases
          </a>
        </div>
      </div>

      {/* Primary recovery buttons */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <button
          type="button"
          className="btn btn-primary"
          onClick={onRecover}
          style={{ height: 34, padding: '0 14px', fontSize: 13, borderRadius: 6 }}
        >
          尝试恢复界面
        </button>
        <button
          type="button"
          className="btn btn-ghost-border"
          onClick={() => void handleClearSwAndReload()}
          style={{ height: 34, padding: '0 14px', fontSize: 13, borderRadius: 6 }}
        >
          清缓存并重载
        </button>
        <button
          type="button"
          className="btn btn-ghost-border"
          onClick={() => void handleCopyError()}
          style={{ height: 34, padding: '0 12px', fontSize: 12.5, borderRadius: 6 }}
        >
          {copied ? '已复制错误详情' : '复制错误信息'}
        </button>
      </div>

      {/* Scrollable diagnostic stack */}
      <pre
        style={{
          margin: 0,
          background: 'var(--bg-input, #1a1f2c)',
          padding: 12,
          borderRadius: 8,
          overflow: 'auto',
          fontSize: 11.5,
          lineHeight: 1.45,
          flex: 1,
          minHeight: 120,
          border: '1px solid var(--border-subtle, #283044)',
        }}
      >
        {error.message}
        {'\n'}
        {error.stack}
      </pre>
    </div>
  );
};
