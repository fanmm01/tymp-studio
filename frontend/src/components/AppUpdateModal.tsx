import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  ExternalLink,
  FolderOpen,
  Minimize2,
  RefreshCw,
  ShieldCheck,
  X,
  Zap,
} from 'lucide-react';
import {
  APP_BUNDLE_VERSION,
  formatBytesCompact,
  type UpdateSourcePolicy,
} from '../platform/appUpdater';
import {
  desktopDownloadUpdate,
  desktopLaunchInstaller,
  desktopRevealDownloadedUpdate,
  desktopStartBackgroundDownload,
  isDesktopUpdateSupported,
} from '../platform/desktopUpdaterBridge';
import {
  hasNativeApkUpdater,
  hasNativeBackgroundUpdater,
  hasNativeWebOtaUpdater,
  nativeApplyReadyWebBundle,
  nativeDownloadAndApplyWebBundle,
  nativeDownloadAndInstallApk,
  nativeGetActiveBundleInfo,
  nativeInstallDownloadedApk,
  nativeOpenInstallPermissionSettings,
  nativeRollbackWebBundle,
  nativeStartBackgroundUpdateDownload,
  openExternalHttpsUrl,
  subscribeApkDownloadProgress,
  subscribeCapacitorAppStateChange,
  type ActiveWebBundleInfo,
} from '../platform/mobileBridge';
import { useStudioStore } from '../store/studioStore';
import { MarkdownView } from './MarkdownView';

function friendlyDownloadError(raw: string, isDesktop: boolean): string {
  if (/ERR_CANCELLED/i.test(raw)) return '已取消下载。';
  if (/ERR_HTML_RESPONSE|ERR_NOT_APK|ERR_NOT_INSTALLER|ERR_NOT_ARCHIVE/i.test(raw)) {
    return isDesktop
      ? '更新源返回了网页或损坏文件而非有效 Windows 安装包（可能是镜像限流），请切换更新源或点击「浏览器打开」。'
      : '更新源返回了网页而非 APK 文件（可能是 Gitee 附件触发了登录校验或限流），请点击下方「浏览器打开下载」。';
  }
  if (/ERR_SHA256_MISMATCH/i.test(raw)) {
    return '下载的更新包 SHA-256 校验失败，已自动清理临时文件以防篡改，请重试或前往浏览器核对发布页。';
  }
  if (/ERR_DELTA_BASE_MISMATCH|ERR_DELTA_CORRUPT|ERR_WEB_DELTA/i.test(raw)) {
    return '增量补丁与本机当前版本基线不匹配，建议关闭增量选项或直接执行全量更新。';
  }
  if (/ERR_UNTRUSTED_URL|ERR_UNTRUSTED_REDIRECT|ERR_INSECURE_REDIRECT/i.test(raw)) {
    return '下载链接未通过 HTTPS 安全主机白名单校验，已拒绝下载。';
  }
  return raw || '下载失败，请重试或改用浏览器打开下载页。';
}

function calcSavingsPct(fullSize?: number | null, patchSize?: number | null): number | null {
  if (!fullSize || !patchSize || fullSize <= 0 || patchSize >= fullSize) return null;
  return Math.max(1, Math.round((1 - patchSize / fullSize) * 100));
}

export const AppUpdateModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const result = useStudioStore((s) => s.appUpdateResult);
  const checking = useStudioStore((s) => s.appUpdateChecking);
  const prefs = useStudioStore((s) => s.appUpdatePrefs);
  const dlState = useStudioStore((s) => s.appUpdateDownload);
  const dirty = useStudioStore((s) => s.dirty);
  const saveCurrentFile = useStudioStore((s) => s.saveCurrentFile);
  const setAppUpdatePrefs = useStudioStore((s) => s.setAppUpdatePrefs);
  const setAppUpdateDownload = useStudioStore((s) => s.setAppUpdateDownload);
  const resetAppUpdateDownload = useStudioStore((s) => s.resetAppUpdateDownload);
  const syncAppUpdateDownloadStatus = useStudioStore((s) => s.syncAppUpdateDownloadStatus);
  const cancelAppUpdateDownload = useStudioStore((s) => s.cancelAppUpdateDownload);
  const checkAppUpdate = useStudioStore((s) => s.checkAppUpdate);
  const skipAppUpdateVersion = useStudioStore((s) => s.skipAppUpdateVersion);
  const showToast = useStudioStore((s) => s.showToast);

  const [otaInfo, setOtaInfo] = useState<ActiveWebBundleInfo | null>(null);
  const [launchingInstaller, setLaunchingInstaller] = useState(false);
  const [applyingWebOta, setApplyingWebOta] = useState(false);
  const openedPermSettingsRef = useRef(false);
  const sawActiveInModalRef = useRef(false);
  const autoLaunchedKeyRef = useRef('');

  const desktopUpdater = isDesktopUpdateSupported();
  const nativeUpdater = hasNativeApkUpdater();
  const nativeBgUpdater = hasNativeBackgroundUpdater();
  const nativeWebOta = hasNativeWebOtaUpdater();

  const downloading = dlState.active;

  // If the user kept this modal open until download finished (did NOT minimize to background),
  // automatically hand off to the OS installer when there are no unsaved edits.
  useEffect(() => {
    if (dlState.active) {
      sawActiveInModalRef.current = true;
      return;
    }
    if (!sawActiveInModalRef.current || dlState.phase !== 'ready') return;
    const key = `${dlState.version}:${dlState.fileName}:${dlState.readyKind}`;
    if (!key || autoLaunchedKeyRef.current === key) return;
    autoLaunchedKeyRef.current = key;
    sawActiveInModalRef.current = false;

    if (desktopUpdater && dlState.readyDesktopFile?.kind === 'installer' && !useStudioStore.getState().dirty) {
      const fn = dlState.readyDesktopFile.fileName;
      showToast(
        dlState.readyDesktopFile.sha256Verified
          ? 'SHA-256 校验通过，正在启动 Windows 安装程序…'
          : '安装包下载完成，正在启动 Windows 安装程序…',
        'success'
      );
      void desktopLaunchInstaller({ fileName: fn, silent: false, quitAfterLaunch: true }).catch((e) => {
        setAppUpdateDownload({ phase: 'error', error: e instanceof Error ? e.message : String(e) });
      });
    } else if (!desktopUpdater && dlState.readyKind === 'apk' && dlState.fileName && dlState.autoLaunchOnReady) {
      void nativeInstallDownloadedApk(dlState.fileName)
        .then((status) => {
          if (status === 'need_install_permission') {
            setAppUpdateDownload({ phase: 'need_permission' });
          } else {
            showToast('校验通过，已调起 Android 系统安装器', 'success');
          }
        })
        .catch(() => {});
    }
  }, [dlState, desktopUpdater, setAppUpdateDownload, showToast]);
  const allowCloseWhileDownloading = prefs.allowBackgroundDownload !== false;
  const canDismiss = !launchingInstaller && !applyingWebOta && (!downloading || allowCloseWhileDownloading);

  const readyDesktopFile =
    desktopUpdater &&
    !downloading &&
    dlState.readyDesktopFile &&
    (!result?.latestVersion || !dlState.readyDesktopFile.version || dlState.readyDesktopFile.version === result.latestVersion)
      ? dlState.readyDesktopFile
      : null;

  const readyApkFile =
    !desktopUpdater &&
    !downloading &&
    dlState.readyKind === 'apk' &&
    dlState.fileName
      ? dlState.fileName
      : null;

  const readyWebOta =
    !desktopUpdater &&
    !downloading &&
    dlState.readyKind === 'web-ota' &&
    dlState.phase === 'ready';

  const needPermission = !desktopUpdater && dlState.phase === 'need_permission' && Boolean(dlState.fileName);
  const downloadErr = !downloading && dlState.phase === 'error' ? friendlyDownloadError(dlState.error, desktopUpdater) : '';

  const verifiedSha =
    !downloading && dlState.sha256 && (dlState.phase === 'ready' || dlState.phase === 'need_permission')
      ? { sha256: dlState.sha256, verified: dlState.sha256Verified }
      : null;

  useEffect(() => {
    void syncAppUpdateDownloadStatus();
  }, [syncAppUpdateDownloadStatus]);

  useEffect(() => {
    if (!nativeWebOta) return;
    void nativeGetActiveBundleInfo().then(setOtaInfo);
  }, [nativeWebOta]);

  // Trigger initial check when opened with no cached result
  useEffect(() => {
    if (!result && !checking) {
      void checkAppUpdate({ manual: true, openModalOnUpdate: false });
    }
  }, [result, checking, checkAppUpdate]);

  // Legacy Android progress fallback when running on older APK without Foreground Service state stream
  useEffect(() => {
    if (!nativeUpdater || nativeBgUpdater) return;
    return subscribeApkDownloadProgress((ev) => {
      setAppUpdateDownload({
        active: ev.phase === 'connecting' || ev.phase === 'downloading' || ev.phase === 'patching' || ev.phase === 'verifying',
        platform: 'android',
        phase: ev.phase,
        downloaded: ev.downloaded,
        total: ev.total,
        percent: ev.percent,
      });
    });
  }, [nativeUpdater, nativeBgUpdater, setAppUpdateDownload]);

  // If user went to Android Settings to grant "Allow from this source", auto-resume install on return
  useEffect(() => {
    if (!needPermission || !readyApkFile) return;
    return subscribeCapacitorAppStateChange((st) => {
      if (!st.isActive || !openedPermSettingsRef.current) return;
      openedPermSettingsRef.current = false;
      void nativeInstallDownloadedApk(readyApkFile)
        .then((status) => {
          if (status === 'installer_launched') {
            setAppUpdateDownload({ phase: 'ready' });
            showToast('已调起 Android 系统安装器', 'success');
          }
        })
        .catch(() => {});
    });
  }, [needPermission, readyApkFile, setAppUpdateDownload, showToast]);

  // Eligible incremental options on Android
  const canApplyWebOta = Boolean(
    nativeWebOta &&
      result?.webBundle?.url &&
      result.webBundle.sha256 &&
      (!result.webBundle.minNativeVersionCode ||
        (result.currentVersionCode ?? 0) >= result.webBundle.minNativeVersionCode)
  );
  const activeWebDelta =
    canApplyWebOta && prefs.preferIncrementalUpdate && result?.webBundleDelta?.url
      ? result.webBundleDelta
      : null;
  const activeApkDelta =
    nativeUpdater && nativeBgUpdater && prefs.preferIncrementalUpdate && result?.apkDelta?.url
      ? result.apkDelta
      : null;

  const apkDeltaSavingsPct = calcSavingsPct(result?.apkSize ?? activeApkDelta?.targetSize, activeApkDelta?.patchSize);
  const webDeltaSavingsPct = calcSavingsPct(result?.webBundle?.size, activeWebDelta?.size);

  const primaryDownloadUrl = desktopUpdater
    ? result?.windowsUrl || result?.releasePageUrl
    : result?.apkUrl || result?.releasePageUrl;
  const primaryAssetName = desktopUpdater ? result?.windowsName ?? null : result?.apkName ?? null;
  const primaryAssetSize = desktopUpdater ? result?.windowsSize ?? null : result?.apkSize ?? null;
  const primaryExpectedSha = desktopUpdater
    ? result?.windowsExpectedSha256 ?? null
    : result?.expectedSha256 ?? null;

  const handleDismiss = (explicitBackground = false) => {
    if (!canDismiss) return;
    if (downloading) {
      showToast(
        desktopUpdater
          ? '已转入后台下载，完成后将在顶栏通知你安装'
          : '已转入后台下载（系统通知栏与顶栏实时同步进度）',
        'info'
      );
    } else if (explicitBackground) {
      return;
    }
    onClose();
  };

  const handleOpenBrowser = async (url?: string | null) => {
    const target = url || primaryDownloadUrl || result?.releasePageUrl;
    if (!target) return;
    try {
      await openExternalHttpsUrl(target);
    } catch (e) {
      showToast(e instanceof Error ? e.message : '无法打开浏览器', 'danger');
    }
  };

  const handleLaunchDesktopInstaller = async (fileName: string, quitAfterLaunch: boolean) => {
    setLaunchingInstaller(true);
    try {
      await desktopLaunchInstaller({ fileName, silent: false, quitAfterLaunch });
      showToast(
        quitAfterLaunch
          ? '已启动 Windows 安装程序，当前窗口即将关闭以完成升级…'
          : '已启动 Windows 安装程序（当前窗口已保留）',
        'success'
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setAppUpdateDownload({ phase: 'error', error: msg });
    } finally {
      setLaunchingInstaller(false);
    }
  };

  const handleSaveAndLaunchDesktopInstaller = async (fileName: string) => {
    setLaunchingInstaller(true);
    try {
      const saved = await saveCurrentFile('before-desktop-update');
      if (!saved) {
        setLaunchingInstaller(false);
        showToast('未能保存当前乐谱，已取消自动退出（可先手动处理后再启动安装）', 'warn');
        return;
      }
      await desktopLaunchInstaller({ fileName, silent: false, quitAfterLaunch: true });
      showToast('已保存乐谱并启动 Windows 安装程序，当前窗口即将关闭…', 'success');
    } catch (e) {
      setAppUpdateDownload({ phase: 'error', error: e instanceof Error ? e.message : String(e) });
      setLaunchingInstaller(false);
    }
  };

  const handleDesktopDownload = async () => {
    if (!result?.windowsUrl) {
      await handleOpenBrowser(result?.releasePageUrl);
      return;
    }
    const ver = result.latestVersion || result.releaseTag || 'latest';
    setAppUpdateDownload({
      active: true,
      platform: 'desktop',
      mode: 'desktop',
      phase: 'connecting',
      downloaded: 0,
      total: result.windowsSize ?? -1,
      percent: 0,
      version: ver,
      fileName: result.windowsName || '',
      bytes: 0,
      bytesSaved: 0,
      resumed: false,
      usedFallbackFull: false,
      fallbackNote: '',
      sha256: '',
      sha256Verified: false,
      readyKind: '',
      readyDesktopFile: null,
      error: '',
    });

    if (prefs.allowBackgroundDownload !== false) {
      try {
        await desktopStartBackgroundDownload({
          url: result.windowsUrl,
          version: ver,
          fileName: result.windowsName || undefined,
          expectedSha256: result.windowsExpectedSha256 || undefined,
        });
        return;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        setAppUpdateDownload({ active: false, phase: 'error', error: msg });
        return;
      }
    }

    // Foreground blocking path if user explicitly disabled background download
    try {
      const res = await desktopDownloadUpdate({
        url: result.windowsUrl,
        version: ver,
        fileName: result.windowsName || undefined,
        expectedSha256: result.windowsExpectedSha256 || undefined,
      });
      setAppUpdateDownload({
        active: false,
        platform: 'desktop',
        mode: 'desktop',
        phase: 'ready',
        downloaded: res.bytes,
        total: res.bytes,
        percent: 100,
        version: res.version || ver,
        fileName: res.fileName,
        bytes: res.bytes,
        sha256: res.sha256,
        sha256Verified: res.sha256Verified,
        readyKind: res.kind,
        readyDesktopFile: res,
        error: '',
      });
      if (res.kind === 'installer' && !useStudioStore.getState().dirty) {
        await handleLaunchDesktopInstaller(res.fileName, true);
      }
    } catch (e) {
      setAppUpdateDownload({ active: false, phase: 'error', error: e instanceof Error ? e.message : String(e) });
    }
  };

  const handleApplyWebOta = async () => {
    if (!result?.webBundle) return;
    const ver = result.webBundle.version;
    const useDelta = Boolean(activeWebDelta && nativeBgUpdater);

    if (nativeBgUpdater) {
      setAppUpdateDownload({
        active: true,
        platform: 'android',
        mode: useDelta ? 'web-delta' : 'web-full',
        phase: 'connecting',
        downloaded: 0,
        total: (useDelta ? activeWebDelta?.size : result.webBundle.size) ?? -1,
        percent: 0,
        version: ver,
        fileName: useDelta ? activeWebDelta!.name : `web-ota-${ver}.zip`,
        bytesSaved:
          useDelta && result.webBundle.size && activeWebDelta?.size
            ? Math.max(0, result.webBundle.size - activeWebDelta.size)
            : 0,
        usedFallbackFull: false,
        fallbackNote: '',
        readyKind: '',
        error: '',
      });
      try {
        await nativeStartBackgroundUpdateDownload({
          mode: useDelta ? 'web-delta' : 'web-full',
          version: ver,
          url: useDelta ? activeWebDelta!.url : result.webBundle.url,
          expectedSha256: useDelta ? activeWebDelta!.sha256 : result.webBundle.sha256,
          fallbackUrl: useDelta ? result.webBundle.url : undefined,
          fallbackSha256: useDelta ? result.webBundle.sha256 : undefined,
          fullSize: result.webBundle.size ?? 0,
          patchSize: useDelta ? (activeWebDelta?.size ?? 0) : (result.webBundle.size ?? 0),
          minNativeVersionCode: result.webBundle.minNativeVersionCode,
          autoLaunchOnReady: false,
        });
      } catch (ex) {
        setAppUpdateDownload({ active: false, phase: 'error', error: ex instanceof Error ? ex.message : String(ex) });
      }
      return;
    }

    // Legacy foreground fallback
    setAppUpdateDownload({
      active: true,
      platform: 'android',
      mode: 'web-full',
      phase: 'connecting',
      downloaded: 0,
      total: result.webBundle.size ?? -1,
      percent: 0,
      version: ver,
      error: '',
    });
    try {
      await nativeDownloadAndApplyWebBundle({
        url: result.webBundle.url,
        version: ver,
        expectedSha256: result.webBundle.sha256,
        minNativeVersionCode: result.webBundle.minNativeVersionCode,
      });
      setAppUpdateDownload({ active: false, phase: 'ready', readyKind: 'web-ota' });
      showToast(`前端热更新 v${ver} 已校验并正在重载界面…`, 'success');
    } catch (ex) {
      setAppUpdateDownload({ active: false, phase: 'error', error: ex instanceof Error ? ex.message : String(ex) });
    }
  };

  const handleApplyStagedWebOta = async (saveFirst = false) => {
    setApplyingWebOta(true);
    try {
      if (saveFirst) {
        const saved = await saveCurrentFile('before-web-ota-apply');
        if (!saved) {
          setApplyingWebOta(false);
          showToast('未能保存当前乐谱，已取消重载', 'warn');
          return;
        }
      }
      await nativeApplyReadyWebBundle();
      showToast(`前端热更新 v${dlState.version || result?.latestVersion || ''} 正在重载生效…`, 'success');
    } catch (ex) {
      setAppUpdateDownload({ phase: 'error', error: ex instanceof Error ? ex.message : String(ex) });
      setApplyingWebOta(false);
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

  const handleDownloadAndInstallApk = async (forceFull = false) => {
    if (!result?.apkUrl) {
      await handleOpenBrowser(result?.releasePageUrl);
      return;
    }
    const ver = result.latestVersion || result.releaseTag || 'latest';
    const useDelta = !forceFull && Boolean(activeApkDelta && nativeBgUpdater);

    if (nativeBgUpdater) {
      const fullBytes = result.apkSize ?? activeApkDelta?.targetSize ?? 0;
      const patchBytes = activeApkDelta?.patchSize ?? 0;
      setAppUpdateDownload({
        active: true,
        platform: 'android',
        mode: useDelta ? 'apk-delta' : 'apk-full',
        phase: 'connecting',
        downloaded: 0,
        total: useDelta ? (patchBytes || -1) : (fullBytes || -1),
        percent: 0,
        version: ver,
        fileName: useDelta ? activeApkDelta!.name : (result.apkName || `tymp-studio-${ver}.apk`),
        bytesSaved: useDelta && fullBytes > patchBytes ? fullBytes - patchBytes : 0,
        usedFallbackFull: false,
        fallbackNote: '',
        readyKind: '',
        sha256: '',
        sha256Verified: false,
        error: '',
      });
      try {
        await nativeStartBackgroundUpdateDownload({
          mode: useDelta ? 'apk-delta' : 'apk-full',
          version: ver,
          url: useDelta ? activeApkDelta!.url : result.apkUrl,
          expectedSha256: useDelta ? activeApkDelta!.patchSha256 : (result.expectedSha256 || undefined),
          targetSha256: useDelta ? activeApkDelta!.targetSha256 : (result.expectedSha256 || undefined),
          fallbackUrl: useDelta ? result.apkUrl : undefined,
          fallbackSha256: useDelta ? (result.expectedSha256 || activeApkDelta!.targetSha256) : undefined,
          fullSize: fullBytes,
          patchSize: useDelta ? patchBytes : fullBytes,
          autoLaunchOnReady: true,
        });
      } catch (e) {
        setAppUpdateDownload({ active: false, phase: 'error', error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }

    // Legacy foreground fallback
    setAppUpdateDownload({
      active: true,
      platform: 'android',
      mode: 'apk-full',
      phase: 'connecting',
      downloaded: 0,
      total: result.apkSize ?? -1,
      percent: 0,
      version: ver,
      error: '',
    });
    try {
      const res = await nativeDownloadAndInstallApk({
        url: result.apkUrl,
        version: ver,
        expectedSha256: result.expectedSha256 || undefined,
      });
      setAppUpdateDownload({
        active: false,
        platform: 'android',
        mode: 'apk-full',
        phase: res.status === 'need_install_permission' ? 'need_permission' : 'ready',
        downloaded: res.bytes,
        total: res.bytes,
        percent: 100,
        fileName: res.fileName,
        bytes: res.bytes,
        sha256: res.sha256,
        sha256Verified: res.sha256Verified,
        readyKind: 'apk',
        error: '',
      });
      if (res.status === 'need_install_permission') {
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
      setAppUpdateDownload({ active: false, phase: 'error', error: e instanceof Error ? e.message : String(e) });
    }
  };

  const handleCancelDownload = async () => {
    await cancelAppUpdateDownload();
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
    if (!readyApkFile) return;
    try {
      const status = await nativeInstallDownloadedApk(readyApkFile);
      if (status === 'installer_launched') {
        setAppUpdateDownload({ phase: 'ready' });
        showToast('已调起 Android 系统安装器', 'success');
      } else {
        setAppUpdateDownload({ phase: 'need_permission' });
        showToast('系统尚未授予「允许安装未知应用」权限，请先前往开启', 'warn');
      }
    } catch (e) {
      setAppUpdateDownload({ phase: 'error', error: e instanceof Error ? e.message : String(e) });
    }
  };

  const handlePolicyChange = (policy: UpdateSourcePolicy) => {
    setAppUpdatePrefs({ sourcePolicy: policy });
    if (!downloading) resetAppUpdateDownload();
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
    const isDelta = dlState.mode === 'apk-delta' || dlState.mode === 'web-delta';
    const pkgLabel = desktopUpdater
      ? '安装包'
      : dlState.mode === 'web-delta'
        ? '前端增量包'
        : dlState.mode === 'web-full'
          ? '前端热更新包'
          : dlState.mode === 'apk-delta'
            ? '增量差分补丁'
            : 'APK';
    if (dlState.phase === 'connecting') return `正在连接下载服务器…`;
    if (dlState.phase === 'patching') {
      return dlState.mode === 'web-delta'
        ? `正在合并校验增量前端文件…（${Math.max(0, dlState.percent)}%）`
        : `正在基于本机 APK 合成新安装包…（${Math.max(0, dlState.percent)}%）`;
    }
    if (dlState.phase === 'verifying') return `正在校验${pkgLabel}与 SHA-256 摘要…`;
    if (dlState.phase === 'downloading') {
      const dl = formatBytesCompact(dlState.downloaded);
      const tot = dlState.total > 0 ? formatBytesCompact(dlState.total) : '';
      const resumeTag = dlState.resumed ? ' · 断点续传' : '';
      const savedTag = isDelta && dlState.bytesSaved > 0 ? ` · 省流 ${formatBytesCompact(dlState.bytesSaved)}` : '';
      return tot
        ? `正在下载${pkgLabel}… ${dl} / ${tot}（${Math.max(0, dlState.percent)}%）${resumeTag}${savedTag}`
        : `正在下载${pkgLabel}… 已下载 ${dl}${resumeTag}`;
    }
    return '后台下载处理中…';
  })();

  return (
    <div
      className="modal-backdrop"
      onMouseDown={() => handleDismiss(false)}
      style={{ zIndex: 1080 }}
      data-testid="app-update-modal"
    >
      <div
        className="modal-card"
        style={{ width: 'min(580px, 94vw)' }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 700, fontSize: 14 }}>
            <Download size={15} color="var(--accent)" />
            <span>应用版本与更新检测</span>
            <span className="badge badge-info">
              v{currentVer}
              {desktopUpdater
                ? ' · Windows 桌面端'
                : result?.currentVersionCode
                  ? ` (#${result.currentVersionCode})`
                  : ''}
            </span>
          </div>
          <button
            className="btn btn-icon"
            onClick={() => handleDismiss(false)}
            disabled={!canDismiss}
            title={downloading ? (allowCloseWhileDownloading ? '关闭窗口并转入后台下载' : '下载中，请先取消下载') : '关闭'}
            data-testid="app-update-close-btn"
          >
            <X size={15} />
          </button>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 11 }}>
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
                resetAppUpdateDownload();
                void checkAppUpdate({ manual: true, openModalOnUpdate: false });
              }}
              data-testid="update-recheck-btn"
            >
              <RefreshCw size={12} className={checking ? 'spin' : ''} />
              {checking ? '检测中…' : '立即检测'}
            </button>
          </div>

          {/* Preferences Checkboxes */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={prefs.autoCheckOnLaunch}
                onChange={(e) => setAppUpdatePrefs({ autoCheckOnLaunch: e.target.checked })}
                data-testid="update-autocheck-toggle"
              />
              <span>启动应用时自动静默检测新版本（每 12 小时一次，默认官方服务器源）</span>
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={prefs.allowBackgroundDownload !== false}
                disabled={downloading}
                onChange={(e) => setAppUpdatePrefs({ allowBackgroundDownload: e.target.checked })}
                data-testid="update-bg-download-toggle"
              />
              <span>
                允许后台下载（关闭本弹窗{desktopUpdater ? '' : '或切换应用/息屏'}时继续断点续传下载）
              </span>
            </label>
            {!desktopUpdater && (
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={prefs.preferIncrementalUpdate !== false}
                  disabled={downloading}
                  onChange={(e) => setAppUpdatePrefs({ preferIncrementalUpdate: e.target.checked })}
                  data-testid="update-incremental-toggle"
                />
                <span>优先使用手机端增量更新（APK 差分补丁 / 前端差量，省流最高 95%+，异常自动回退全量）</span>
              </label>
            )}
          </div>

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
                  {primaryAssetName ? (
                    <>
                      <code style={{ fontFamily: 'var(--font-mono)' }}>{primaryAssetName}</code>
                      {primaryAssetSize ? <span>· {formatBytesCompact(primaryAssetSize)}</span> : null}
                      {desktopUpdater && result.windowsKind && (
                        <span className="badge badge-info">
                          {result.windowsKind === 'installer' ? 'Windows 安装程序' : '便携版 ZIP'}
                        </span>
                      )}
                    </>
                  ) : (
                    <span>
                      {desktopUpdater
                        ? '该 Release 暂未附带 Windows 安装包，请点击「浏览器打开」前往发行页查看。'
                        : '该 Release 未附带 .apk 文件，请点击「浏览器打开」查看发行页。'}
                    </span>
                  )}
                  {primaryExpectedSha && (
                    <span className="badge badge-success" style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                      <ShieldCheck size={11} /> 含 SHA-256 校验
                    </span>
                  )}
                  {activeApkDelta && (
                    <span
                      className="badge badge-success"
                      data-testid="apk-delta-available-badge"
                      style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}
                    >
                      <Zap size={11} /> APK 增量差分 {formatBytesCompact(activeApkDelta.patchSize)}
                      {apkDeltaSavingsPct ? `（省流 ${apkDeltaSavingsPct}%）` : ''}
                    </span>
                  )}
                  {activeWebDelta && (
                    <span
                      className="badge badge-success"
                      data-testid="web-delta-available-badge"
                      style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}
                    >
                      <Zap size={11} /> 前端增量 {formatBytesCompact(activeWebDelta.size)}
                      {webDeltaSavingsPct ? `（省流 ${webDeltaSavingsPct}%）` : ''}
                    </span>
                  )}
                </div>
              </div>

              {result.releaseNotes.trim() && (
                <div
                  style={{
                    maxHeight: 190,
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

              {/* Fallback notice if delta automatically switched to full */}
              {dlState.usedFallbackFull && dlState.fallbackNote && (
                <div
                  style={{
                    padding: '7px 10px',
                    borderRadius: 7,
                    background: 'var(--bg-panel-alt)',
                    border: '1px solid var(--border-strong)',
                    fontSize: 11.5,
                    color: 'var(--text-secondary)',
                  }}
                >
                  ℹ️ {dlState.fallbackNote}
                </div>
              )}

              {/* Live Download Progress (with Background Minimize & Cancel) */}
              {downloading && (
                <div
                  data-testid="update-progress-box"
                  style={{
                    padding: '10px 12px',
                    borderRadius: 8,
                    background: 'var(--bg-panel-alt)',
                    border: '1px solid var(--accent)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 7,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
                    <span style={{ flex: 1, minWidth: 160 }}>{progressPhaseText}</span>
                    <div style={{ display: 'flex', gap: 6 }}>
                      {allowCloseWhileDownloading && (
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost-border"
                          onClick={() => handleDismiss(true)}
                          data-testid="update-minimize-bg-btn"
                        >
                          <Minimize2 size={12} /> 后台下载
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost-border"
                        onClick={() => void handleCancelDownload()}
                        data-testid="update-cancel-dl-btn"
                      >
                        取消下载
                      </button>
                    </div>
                  </div>
                  <div style={{ height: 6, borderRadius: 99, background: 'var(--bg-input)', overflow: 'hidden' }}>
                    <div
                      style={{
                        height: '100%',
                        width: `${dlState.percent >= 0 ? Math.min(100, Math.max(4, dlState.percent)) : 35}%`,
                        background: dlState.phase === 'patching' ? 'var(--success, #22c55e)' : 'var(--accent)',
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
                  {verifiedSha.verified ? '✓ SHA-256 校验通过：' : '更新包 SHA-256：'}
                  {verifiedSha.sha256}
                  {dlState.bytesSaved > 0 ? `（本次增量更新节省流量 ${formatBytesCompact(dlState.bytesSaved)}）` : ''}
                </div>
              )}

              {/* Staged Android Web OTA Ready Box (Safe Apply without interrupting unsaved edits) */}
              {readyWebOta && (
                <div
                  data-testid="android-ready-web-ota-box"
                  style={{
                    padding: '10px 12px',
                    borderRadius: 8,
                    background: dirty ? 'var(--warn-soft, rgba(245, 158, 11, 0.14))' : 'var(--bg-panel-alt)',
                    border: `1px solid ${dirty ? 'var(--warn)' : 'var(--success, #22c55e)'}`,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    fontSize: 12,
                  }}
                >
                  <div style={{ fontWeight: 600 }}>
                    {dirty
                      ? `前端热更新 v${dlState.version || result.latestVersion} 已在后台校验就绪，当前乐谱有未保存改动：建议先保存再重载应用。`
                      : `前端热更新 v${dlState.version || result.latestVersion} 已下载并校验完成（含双次启动失败自动回滚保护），点击即可重载生效。`}
                  </div>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    {dirty && (
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={applyingWebOta}
                        onClick={() => void handleApplyStagedWebOta(true)}
                      >
                        <Zap size={12} /> 保存乐谱并立即生效
                      </button>
                    )}
                    <button
                      type="button"
                      className={`btn btn-sm ${dirty ? 'btn-ghost-border' : 'btn-success'}`}
                      disabled={applyingWebOta}
                      onClick={() => void handleApplyStagedWebOta(false)}
                      data-testid="apply-staged-web-ota-btn"
                    >
                      <Zap size={12} /> {applyingWebOta ? '正在重载…' : '立即应用并重载'}
                    </button>
                  </div>
                </div>
              )}

              {/* Desktop Ready Installer Actions (Unsaved-score-safe!) */}
              {desktopUpdater && readyDesktopFile && !downloading && (
                <div
                  data-testid="desktop-ready-installer-box"
                  style={{
                    padding: '10px 12px',
                    borderRadius: 8,
                    background: dirty ? 'var(--warn-soft, rgba(245, 158, 11, 0.14))' : 'var(--bg-panel-alt)',
                    border: `1px solid ${dirty ? 'var(--warn)' : 'var(--border-strong)'}`,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    fontSize: 12,
                  }}
                >
                  <div style={{ fontWeight: 600 }}>
                    {readyDesktopFile.kind === 'installer'
                      ? dirty
                        ? '安装包已在后台就绪，但当前乐谱有未保存改动：建议先保存后再退出并启动安装程序。'
                        : 'Windows 安装程序已下载并校验就绪，点击下方按钮即可启动升级。'
                      : '便携版 ZIP 已下载并校验就绪，请打开文件夹解压替换即可完成更新。'}
                  </div>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    {readyDesktopFile.kind === 'installer' && dirty && (
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={launchingInstaller}
                        onClick={() => void handleSaveAndLaunchDesktopInstaller(readyDesktopFile.fileName)}
                        data-testid="desktop-save-and-install-btn"
                      >
                        <Download size={12} /> 保存乐谱并立即安装
                      </button>
                    )}
                    {readyDesktopFile.kind === 'installer' && (
                      <button
                        type="button"
                        className={`btn btn-sm ${dirty ? 'btn-ghost-border' : 'btn-primary'}`}
                        disabled={launchingInstaller}
                        onClick={() => void handleLaunchDesktopInstaller(readyDesktopFile.fileName, !dirty)}
                        data-testid="desktop-launch-installer-btn"
                      >
                        <Download size={12} /> {dirty ? '仅启动安装程序（保留当前窗口）' : '立即启动安装程序并更新'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost-border"
                      onClick={() => void desktopRevealDownloadedUpdate(readyDesktopFile.fileName)}
                      data-testid="desktop-reveal-update-btn"
                    >
                      <FolderOpen size={12} /> 在文件夹中显示
                    </button>
                  </div>
                </div>
              )}

              {/* Android Ready APK Box */}
              {!desktopUpdater && readyApkFile && !needPermission && !downloading && (
                <div
                  data-testid="android-ready-apk-box"
                  style={{
                    padding: '10px 12px',
                    borderRadius: 8,
                    background: 'var(--bg-panel-alt)',
                    border: '1px solid var(--success, #22c55e)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    flexWrap: 'wrap',
                    fontSize: 12,
                  }}
                >
                  <span style={{ fontWeight: 600 }}>
                    v{dlState.version || result.latestVersion} 安装包已{dlState.mode === 'apk-delta' ? '通过增量补丁合成并' : '在后台'}校验就绪
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => void handleResumeInstall()}
                    data-testid="android-install-ready-apk-btn"
                  >
                    <Download size={12} /> 立即安装 APK
                  </button>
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

              {/* Download Error + Full/Browser Fallback */}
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
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    {!desktopUpdater && nativeUpdater && result.apkUrl && dlState.mode === 'apk-delta' && (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost-border"
                        onClick={() => void handleDownloadAndInstallApk(true)}
                      >
                        改用全量 APK 下载
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost-border"
                      onClick={() => void handleOpenBrowser(primaryDownloadUrl || result.releasePageUrl)}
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
          {result?.status === 'update-available' && canApplyWebOta && !downloading && !readyWebOta && (
            <button
              type="button"
              className="btn btn-success"
              onClick={() => void handleApplyWebOta()}
              data-testid="update-web-ota-btn"
              title={
                activeWebDelta
                  ? '仅下载变动文件差量热更新包，SHA-256 逐文件验签后免重装 APK 生效'
                  : '仅下载前端热更新包，SHA-256 验签后免重装 APK 立即生效'
              }
            >
              ⚡{' '}
              {activeWebDelta
                ? `增量热更新 (${formatBytesCompact(activeWebDelta.size)})`
                : `极速热更新 ${result.webBundle?.size ? `(${formatBytesCompact(result.webBundle.size)})` : '(~1.6 MB)'}`}
            </button>
          )}
          {result?.status === 'update-available' && (
            <button
              type="button"
              className="btn btn-ghost-border"
              disabled={downloading}
              onClick={() => void handleOpenBrowser(primaryDownloadUrl || result.releasePageUrl)}
              data-testid="update-open-browser-btn"
            >
              <ExternalLink size={13} /> 浏览器打开
            </button>
          )}
          <button
            type="button"
            className="btn"
            disabled={!canDismiss}
            onClick={() => handleDismiss(false)}
          >
            {downloading ? '转入后台' : result?.status === 'update-available' ? '稍后再说' : '关闭'}
          </button>
          {result?.status === 'update-available' && (
            desktopUpdater && result.windowsUrl ? (
              readyDesktopFile && !downloading ? (
                readyDesktopFile.kind === 'installer' ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={launchingInstaller}
                    onClick={() =>
                      void (dirty
                        ? handleSaveAndLaunchDesktopInstaller(readyDesktopFile.fileName)
                        : handleLaunchDesktopInstaller(readyDesktopFile.fileName, true))
                    }
                    data-testid="update-desktop-install-ready-btn"
                  >
                    <Download size={13} /> {dirty ? '保存并启动安装' : '立即启动安装程序'}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void desktopRevealDownloadedUpdate(readyDesktopFile.fileName)}
                  >
                    <FolderOpen size={13} /> 打开 ZIP 所在目录
                  </button>
                )
              ) : (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={downloading}
                  onClick={() => void handleDesktopDownload()}
                  data-testid="update-desktop-download-btn"
                >
                  <Download size={13} />{' '}
                  {downloading
                    ? '后台下载中…'
                    : result.windowsKind === 'installer'
                      ? '后台下载并安装更新'
                      : '下载 Windows 便携版'}
                </button>
              )
            ) : nativeUpdater && result.apkUrl ? (
              readyApkFile && !downloading ? (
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
                  onClick={() => void handleDownloadAndInstallApk(false)}
                  data-testid="update-download-install-btn"
                >
                  <Download size={13} />{' '}
                  {downloading
                    ? '后台下载中…'
                    : activeApkDelta
                      ? `增量更新 (${formatBytesCompact(activeApkDelta.patchSize)})`
                      : '后台下载并安装'}
                </button>
              )
            ) : (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleOpenBrowser(primaryDownloadUrl || result.releasePageUrl)}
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
