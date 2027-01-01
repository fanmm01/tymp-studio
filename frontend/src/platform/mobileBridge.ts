/**
 * Platform bridge for Capacitor 7 (Android / iOS) with graceful Web PWA & Desktop fallbacks.
 * Uses Capacitor's global native plugin registry (`window.Capacitor?.Plugins`) so Vite bundles
 * cleanly across Desktop Wails, Self-Hosted Web, PWA, Android APK, and iOS IPA with zero bundler bloat.
 */

import { desktopOpenExternalUrl, isDesktopUpdateSupported } from './desktopUpdaterBridge';

type CapListenerHandle = { remove: () => Promise<void> | void };
type CapListenerResult = CapListenerHandle | Promise<CapListenerHandle> | void;

interface CapWindow extends Window {
  Capacitor?: {
    isNativePlatform?: () => boolean;
    getPlatform?: () => 'android' | 'ios' | 'web';
    convertFileSrc?: (filePath: string) => string;
    Plugins?: {
      Filesystem?: {
        writeFile: (opts: { path: string; data: string; directory: string; encoding?: string; recursive?: boolean }) => Promise<{ uri: string }>;
        readFile: (opts: { path: string; directory?: string; encoding?: string }) => Promise<{ data: string }>;
        deleteFile: (opts: { path: string; directory: string }) => Promise<void>;
        readdir: (opts: { path: string; directory: string }) => Promise<{ files: Array<{ name: string; type: string; size?: number; mtime?: number }> }>;
        mkdir: (opts: { path: string; directory: string; recursive?: boolean }) => Promise<void>;
        stat: (opts: { path: string; directory: string }) => Promise<{ type: string; size: number; mtime: number; uri: string }>;
        getUri: (opts: { path: string; directory: string }) => Promise<{ uri: string }>;
      };
      Share?: {
        share: (opts: { title?: string; text?: string; url?: string; files?: string[]; dialogTitle?: string }) => Promise<void>;
      };
      Haptics?: {
        impact: (opts: { style: 'LIGHT' | 'MEDIUM' | 'HEAVY' }) => Promise<void>;
        selectionChanged?: () => Promise<void>;
      };
      KeepAwake?: {
        keepAwake: () => Promise<void>;
        allowSleep: () => Promise<void>;
      };
      Network?: {
        getStatus: () => Promise<{ connected: boolean; connectionType: string }>;
        addListener: (ev: 'networkStatusChange', cb: (s: { connected: boolean; connectionType: string }) => void) => CapListenerResult;
      };
      Preferences?: {
        get: (opts: { key: string }) => Promise<{ value: string | null }>;
        set: (opts: { key: string; value: string }) => Promise<void>;
        remove: (opts: { key: string }) => Promise<void>;
      };
      StatusBar?: {
        setStyle: (opts: { style: 'DARK' | 'LIGHT' }) => Promise<void>;
        setBackgroundColor?: (opts: { color: string }) => Promise<void>;
      };
      App?: {
        addListener: (
          ev: 'appUrlOpen' | 'appStateChange' | 'backButton',
          cb: (data: any) => void
        ) => CapListenerResult;
        getLaunchUrl?: () => Promise<{ url?: string } | null> | { url?: string } | null;
        exitApp?: () => Promise<void> | void;
      };
      TympSecureStorage?: {
        get: (opts: { key: string }) => Promise<{ value: string | null }>;
        set: (opts: { key: string; value: string }) => Promise<void>;
        remove: (opts: { key: string }) => Promise<void>;
      };
      TympFileBridge?: {
        readContentUri: (opts: { uri: string }) => Promise<{ name: string; base64: string; size: number }>;
        saveWithSaf?: (opts: { filename: string; mime: string; base64: string }) => Promise<{ saved: boolean; name?: string }>;
        pickWorkspaceDirectory?: () => Promise<{ picked: boolean; treeUri?: string; displayName?: string }>;
        getWorkspaceDirectory?: () => Promise<{ configured: boolean; treeUri?: string; displayName?: string; revoked?: boolean }>;
        clearWorkspaceDirectory?: () => Promise<{ cleared: boolean }>;
        listTreeFiles?: () => Promise<{ files: Array<{ name: string; path: string; isDir: boolean; size: number; modTime: string; isScore: boolean }> }>;
        readTreeFile?: (opts: { path: string }) => Promise<{ found: boolean; content?: string; size?: number; modTime?: string }>;
        writeTreeFile?: (opts: { path: string; content: string }) => Promise<{ ok: boolean; size: number; modTime: string }>;
        deleteTreeFile?: (opts: { path: string }) => Promise<{ deleted: boolean }>;
      };
      TympSystemBars?: {
        setSystemBars: (opts: {
          backgroundColor: string;
          navBackgroundColor?: string;
          isLight: boolean;
          mode?: 'dark' | 'light' | 'system';
          lightBg?: string;
          lightNavBg?: string;
          darkBg?: string;
          darkNavBg?: string;
        }) => Promise<void>;
      };
      TympAppUpdater?: {
        getAppInfo: () => Promise<{
          packageName: string;
          versionName: string;
          versionCode: number;
          canRequestPackageInstalls: boolean;
          sdkInt: number;
          installedApkSha256?: string;
          installedApkSize?: number;
          notificationsGranted?: boolean;
        }>;
        fetchText: (opts: { url: string }) => Promise<{
          status: number;
          contentType: string;
          finalUrl: string;
          text: string;
        }>;
        downloadAndInstallApk: (opts: {
          url: string;
          version: string;
          expectedSha256?: string;
        }) => Promise<{
          status: 'installer_launched' | 'need_install_permission';
          bytes: number;
          sha256: string;
          sha256Verified: boolean;
          fileName: string;
        }>;
        startBackgroundDownload?: (opts: {
          mode: NativeUpdateDownloadMode;
          version: string;
          url: string;
          expectedSha256?: string;
          targetSha256?: string;
          fallbackUrl?: string;
          fallbackSha256?: string;
          fullSize?: number;
          patchSize?: number;
          minNativeVersionCode?: number;
          autoLaunchOnReady?: boolean;
        }) => Promise<{ started: boolean; state: NativeUpdateDownloadState }>;
        getDownloadStatus?: () => Promise<NativeUpdateDownloadState>;
        applyReadyWebBundle?: () => Promise<{ ok: boolean; version: string; path: string }>;
        cancelDownload: () => Promise<{ cancelled: boolean }>;
        openInstallPermissionSettings: () => Promise<{ opened: boolean }>;
        installDownloadedApk: (opts?: { fileName?: string }) => Promise<{
          status: 'installer_launched' | 'need_install_permission';
        }>;
        openExternalUrl: (opts: { url: string }) => Promise<{ opened: boolean }>;
        getActiveBundleInfo?: () => Promise<{
          isOtaActive: boolean;
          activeVersion: string;
          activePath: string;
          confirmed: boolean;
          autoRolledBack: boolean;
        }>;
        confirmBundleHealthy?: () => Promise<{ ok: boolean }>;
        rollbackWebBundle?: () => Promise<{ ok: boolean }>;
        downloadAndApplyWebBundle?: (opts: {
          url: string;
          version: string;
          expectedSha256: string;
          minNativeVersionCode?: number;
        }) => Promise<{ ok: boolean; version: string; files: number; sha256: string; path: string }>;
        addListener?: (
          ev: 'downloadProgress' | 'downloadState' | 'openUpdateModal',
          cb: (ev: any) => void
        ) => CapListenerResult;
      };
      TympSvs?: {
        getStatus: () => Promise<import('../api/types').SvsStatus>;
        installPreset: (opts: { presetId: string }) => Promise<{ ok: boolean; started?: boolean; presetId?: string }>;
        installFromUrl: (opts: { url: string; name?: string }) => Promise<{ ok: boolean; started?: boolean; voicebankId?: string }>;
        cancelInstall: () => Promise<{ cancelled: boolean }>;
        pickAndImportZip: () => Promise<{ ok?: boolean; cancelled?: boolean; voicebank?: import('../api/types').SvsVoicebankInfo }>;
        deleteVoicebank: (opts: { id: string }) => Promise<{ ok: boolean }>;
        clearCache: () => Promise<{ ok: boolean }>;
        unloadEngine: () => Promise<{ ok: boolean }>;
        renderPhrase: (opts: {
          voicebankId: string;
          lang?: string;
          notes: import('../api/types').SvsPhraseNote[];
          expression?: import('../api/types').SvsExpressionParams;
        }) => Promise<{
          filePath: string;
          cacheHit: boolean;
          singer: string;
          sampleRate: number;
          frames: number;
          durationSec: number;
          padPreSec: number;
        }>;
        addListener?: (
          ev: 'svsInstallProgress',
          cb: (ev: import('../api/types').SvsInstallProgress) => void
        ) => CapListenerResult;
      };
    };
  };
}

function getCap(): CapWindow['Capacitor'] | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as CapWindow).Capacitor;
}

export function isCapacitorNative(): boolean {
  try {
    const cap = getCap();
    if (!cap) return false;
    if (typeof cap.isNativePlatform === 'function') return Boolean(cap.isNativePlatform());
    const p = cap.getPlatform?.();
    return p === 'android' || p === 'ios';
  } catch {
    return false;
  }
}

export function getPlatformKind(): 'android' | 'ios' | 'web' {
  try {
    return getCap()?.getPlatform?.() ?? 'web';
  } catch {
    return 'web';
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.includes(',') ? b64.slice(b64.indexOf(',') + 1) : b64;
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function hapticTap(style: 'light' | 'medium' = 'light'): void {
  const haptics = getCap()?.Plugins?.Haptics;
  if (haptics?.impact) {
    try {
      void Promise.resolve(haptics.impact({ style: style === 'medium' ? 'MEDIUM' : 'LIGHT' })).catch(() => {});
    } catch {
      // ignore
    }
    return;
  }
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    const ua = (navigator as Navigator & { userActivation?: { hasBeenActive?: boolean } }).userActivation;
    if (ua && !ua.hasBeenActive) return;
    try {
      navigator.vibrate(style === 'medium' ? 18 : 10);
    } catch {
      // ignore blocked vibration
    }
  }
}

let wakeLockSentinel: { release: () => Promise<void> } | null = null;

export async function keepAwake(active: boolean): Promise<void> {
  const plugin = getCap()?.Plugins?.KeepAwake;
  if (plugin) {
    try {
      if (active) await plugin.keepAwake();
      else await plugin.allowSleep();
      return;
    } catch {
      // fall through
    }
  }
  const nav = typeof navigator !== 'undefined' ? (navigator as unknown as { wakeLock?: { request: (t: 'screen') => Promise<{ release: () => Promise<void> }> } }) : undefined;
  if (!nav?.wakeLock) return;
  try {
    if (active) {
      if (!wakeLockSentinel) {
        wakeLockSentinel = await nav.wakeLock.request('screen');
      }
    } else if (wakeLockSentinel) {
      await wakeLockSentinel.release();
      wakeLockSentinel = null;
    }
  } catch {
    // ignore wakeLock permission failure
  }
}

export interface NativeSystemBarOptions {
  backgroundColor?: string;
  navBackgroundColor?: string;
  mode?: 'dark' | 'light' | 'system';
  lightBg?: string;
  lightNavBg?: string;
  darkBg?: string;
  darkNavBg?: string;
}

export async function syncNativeStatusBar(
  theme: 'dark' | 'light',
  opts?: NativeSystemBarOptions
): Promise<void> {
  const isLight = theme === 'light';
  const color = opts?.backgroundColor || (isLight ? '#f2eee6' : '#181c24');
  const navColor = opts?.navBackgroundColor || color;

  if (typeof document !== 'undefined') {
    const metas = document.querySelectorAll('meta[name="theme-color"]');
    metas.forEach((m) => m.setAttribute('content', color));
    const appleMeta = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
    if (appleMeta) {
      appleMeta.setAttribute('content', isLight ? 'default' : 'black-translucent');
    }
  }

  const plugins = getCap()?.Plugins;
  if (plugins?.TympSystemBars?.setSystemBars) {
    try {
      await plugins.TympSystemBars.setSystemBars({
        backgroundColor: color,
        navBackgroundColor: navColor,
        isLight,
        mode: opts?.mode ?? theme,
        lightBg: opts?.lightBg ?? '#f2eee6',
        lightNavBg: opts?.lightNavBg ?? opts?.lightBg ?? '#f2eee6',
        darkBg: opts?.darkBg ?? '#181c24',
        darkNavBg: opts?.darkNavBg ?? opts?.darkBg ?? '#181c24',
      });
    } catch {
      // ignore and allow StatusBar fallback below
    }
  }

  const sb = plugins?.StatusBar;
  if (!sb) return;
  try {
    // Capacitor StatusBar: 'LIGHT' = dark text/icons for light background; 'DARK' = light text/icons for dark background
    await sb.setStyle({ style: isLight ? 'LIGHT' : 'DARK' });
    await sb.setBackgroundColor?.({ color });
  } catch {
    // ignore
  }
}

export async function lockLandscape(lock: boolean): Promise<boolean> {
  if (typeof screen === 'undefined') return false;
  const ori = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void>; unlock?: () => void };
  if (!ori) return false;
  try {
    if (lock && typeof ori.lock === 'function') {
      await ori.lock('landscape');
      return true;
    }
    if (!lock && typeof ori.unlock === 'function') {
      ori.unlock();
      return true;
    }
  } catch {
    // Some browsers require fullscreen before locking
  }
  return false;
}

/**
 * Exports a binary file safely across Android/iOS Capacitor WebView (SAF / Cache + Share Sheet)
 * and standard desktop/mobile browsers (Web Share API fallback or `<a download>`).
 */
export async function exportNativeFile(filename: string, bytes: Uint8Array, mime = 'application/octet-stream'): Promise<string> {
  if (!bytes || bytes.byteLength === 0) {
    throw new Error(`导出文件 "${filename}" 为空（0 字节）`);
  }
  const safeName = filename.replace(/[\\/:*?"<>|]+/g, '_') || 'export.bin';
  const plugins = getCap()?.Plugins;

  if (isCapacitorNative() && plugins?.Filesystem) {
    const b64 = bytesToBase64(bytes);
    // Prefer native Android SAF save dialog when available.
    // IMPORTANT: `saved === false` indicates an explicit user cancellation — return '' immediately
    // without writing to CACHE/DOCUMENTS or launching the Share Sheet!
    if (plugins.TympFileBridge?.saveWithSaf) {
      let safRes: { saved: boolean; name?: string; cancelled?: boolean } | null = null;
      try {
        safRes = await plugins.TympFileBridge.saveWithSaf({ filename: safeName, mime, base64: b64 });
      } catch {
        // Only fall back to Cache + Share Sheet if SAF bridge threw an unexpected runtime failure.
        safRes = null;
      }
      if (safRes !== null) {
        if (safRes.saved) return safRes.name || safeName;
        return '';
      }
    }
    const exportPath = `exports/${safeName}`;
    await plugins.Filesystem.writeFile({
      path: exportPath,
      data: b64,
      directory: 'CACHE',
      recursive: true,
    });
    const { uri } = await plugins.Filesystem.getUri({ path: exportPath, directory: 'CACHE' });
    // Also mirror a copy into Documents/TympStudio/exports for offline user access
    try {
      await plugins.Filesystem.writeFile({
        path: `TympStudio/exports/${safeName}`,
        data: b64,
        directory: 'DOCUMENTS',
        recursive: true,
      });
    } catch {
      // non-fatal on scoped storage
    }
    if (plugins.Share) {
      await plugins.Share.share({
        title: safeName,
        url: uri,
        files: [uri],
        dialogTitle: `导出 / 分享 ${safeName}`,
      });
    }
    return safeName;
  }

  // Standard Web / PWA download
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safeName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
  return safeName;
}

export async function getNetworkStatus(): Promise<{ connected: boolean; connectionType: string }> {
  const net = getCap()?.Plugins?.Network;
  if (net?.getStatus) {
    try {
      return await net.getStatus();
    } catch {
      // fallback
    }
  }
  const connected = typeof navigator !== 'undefined' ? navigator.onLine !== false : true;
  const conn = typeof navigator !== 'undefined'
    ? (navigator as unknown as { connection?: { type?: string; effectiveType?: string } }).connection
    : undefined;
  return {
    connected,
    connectionType: conn?.type || conn?.effectiveType || (connected ? 'unknown' : 'none'),
  };
}

/**
 * Safely attaches a Capacitor plugin event listener.
 * NOTE: Capacitor's raw native bridge (`window.Capacitor.Plugins.<Name>.addListener`)
 * returns `{ remove: async () => ... }` SYNCHRONOUSLY, whereas `@capacitor/*` JS wrappers
 * return `Promise<{ remove }>`. Calling `.then(...)` directly on `addListener(...)` crashes
 * Android/iOS native WebViews with `TypeError: ...addListener(...).then is not a function`.
 */
function attachCapListener<T>(
  plugin: { addListener?: (ev: any, cb: (payload: T) => void) => CapListenerResult } | undefined,
  eventName: string,
  cb: (payload: T) => void
): () => void {
  if (!plugin || typeof plugin.addListener !== 'function') return () => {};
  let disposed = false;
  let removeHandle: (() => Promise<void>) | null = null;

  const bindHandle = (h: CapListenerHandle | void | null | undefined) => {
    if (!h || typeof h.remove !== 'function') return;
    const invokeRemove = () => {
      try {
        return Promise.resolve(h.remove()).catch(() => {});
      } catch {
        return Promise.resolve();
      }
    };
    if (disposed) {
      void invokeRemove();
    } else {
      removeHandle = invokeRemove;
    }
  };

  try {
    const res = plugin.addListener(eventName, (payload) => {
      if (!disposed) cb(payload);
    });
    if (res && typeof (res as Promise<CapListenerHandle>).then === 'function') {
      void Promise.resolve(res).then(bindHandle).catch(() => {});
    } else {
      bindHandle(res as CapListenerHandle | void);
    }
  } catch {
    // ignore native listener bridge error
  }

  return () => {
    disposed = true;
    if (removeHandle) {
      const fn = removeHandle;
      removeHandle = null;
      void fn();
    }
  };
}

export function subscribeCapacitorAppStateChange(
  cb: (state: { isActive: boolean }) => void
): () => void {
  return attachCapListener<{ isActive: boolean }>(getCap()?.Plugins?.App, 'appStateChange', (st) => {
    cb(st ?? { isActive: false });
  });
}

export function subscribeCapacitorBackButton(cb: () => void): () => void {
  return attachCapListener<unknown>(getCap()?.Plugins?.App, 'backButton', () => {
    cb();
  });
}

export interface NativeAppInfo {
  packageName: string;
  versionName: string;
  versionCode: number;
  canRequestPackageInstalls: boolean;
  sdkInt: number;
  installedApkSha256?: string;
  installedApkSize?: number;
  notificationsGranted?: boolean;
}

export type NativeUpdateDownloadMode = 'apk-delta' | 'apk-full' | 'web-delta' | 'web-full';

export interface ApkDownloadProgress {
  phase: 'idle' | 'connecting' | 'downloading' | 'patching' | 'verifying' | 'need_permission' | 'ready' | 'error' | 'cancelled';
  downloaded: number;
  total: number;
  percent: number;
}

export interface NativeUpdateDownloadState {
  active: boolean;
  mode: NativeUpdateDownloadMode | '';
  phase: ApkDownloadProgress['phase'];
  downloaded: number;
  total: number;
  percent: number;
  version: string;
  fileName: string;
  sha256: string;
  sha256Verified: boolean;
  bytes: number;
  bytesSaved: number;
  readyKind: 'apk' | 'web-ota' | '';
  stagedWebPath: string;
  usedFallbackFull: boolean;
  fallbackNote: string;
  autoLaunchOnReady: boolean;
  error: string;
}

export interface ApkInstallResult {
  status: 'installer_launched' | 'need_install_permission';
  bytes: number;
  sha256: string;
  sha256Verified: boolean;
  fileName: string;
}

export function hasNativeApkUpdater(): boolean {
  return Boolean(isCapacitorNative() && getCap()?.Plugins?.TympAppUpdater?.downloadAndInstallApk);
}

export function hasNativeBackgroundUpdater(): boolean {
  return Boolean(isCapacitorNative() && getCap()?.Plugins?.TympAppUpdater?.startBackgroundDownload);
}

export function hasNativeWebOtaUpdater(): boolean {
  return Boolean(isCapacitorNative() && getCap()?.Plugins?.TympAppUpdater?.downloadAndApplyWebBundle);
}

export interface ActiveWebBundleInfo {
  isOtaActive: boolean;
  activeVersion: string;
  activePath: string;
  confirmed: boolean;
  autoRolledBack: boolean;
}

export async function nativeGetActiveBundleInfo(): Promise<ActiveWebBundleInfo | null> {
  const u = getCap()?.Plugins?.TympAppUpdater;
  if (!isCapacitorNative() || !u?.getActiveBundleInfo) return null;
  try {
    return await u.getActiveBundleInfo();
  } catch {
    return null;
  }
}

export async function nativeConfirmBundleHealthy(): Promise<void> {
  const u = getCap()?.Plugins?.TympAppUpdater;
  if (!isCapacitorNative() || !u?.confirmBundleHealthy) return;
  try {
    await u.confirmBundleHealthy();
  } catch {
    /* ignore */
  }
}

export async function nativeRollbackWebBundle(): Promise<boolean> {
  const u = getCap()?.Plugins?.TympAppUpdater;
  if (!isCapacitorNative() || !u?.rollbackWebBundle) return false;
  const res = await u.rollbackWebBundle();
  return Boolean(res?.ok);
}

export async function nativeDownloadAndApplyWebBundle(opts: {
  url: string;
  version: string;
  expectedSha256: string;
  minNativeVersionCode?: number;
}): Promise<{ ok: boolean; version: string; files: number; sha256: string }> {
  const u = getCap()?.Plugins?.TympAppUpdater;
  if (!isCapacitorNative() || !u?.downloadAndApplyWebBundle) {
    throw new Error('当前环境不支持端侧 Web OTA 热更新');
  }
  return await u.downloadAndApplyWebBundle(opts);
}

export async function getNativeAppInfo(): Promise<NativeAppInfo | null> {
  const updater = getCap()?.Plugins?.TympAppUpdater;
  if (!updater?.getAppInfo) return null;
  try {
    return await updater.getAppInfo();
  } catch {
    return null;
  }
}

export async function nativeFetchReleaseText(url: string): Promise<{
  status: number;
  contentType: string;
  finalUrl: string;
  text: string;
} | null> {
  const updater = getCap()?.Plugins?.TympAppUpdater;
  if (!isCapacitorNative() || !updater?.fetchText) return null;
  return await updater.fetchText({ url });
}

export function subscribeApkDownloadProgress(cb: (ev: ApkDownloadProgress) => void): () => void {
  return attachCapListener<ApkDownloadProgress>(getCap()?.Plugins?.TympAppUpdater, 'downloadProgress', cb);
}

export function subscribeNativeUpdateDownloadState(cb: (st: NativeUpdateDownloadState) => void): () => void {
  return attachCapListener<NativeUpdateDownloadState>(getCap()?.Plugins?.TympAppUpdater, 'downloadState', cb);
}

export function subscribeNativeOpenUpdateModal(cb: () => void): () => void {
  return attachCapListener<unknown>(getCap()?.Plugins?.TympAppUpdater, 'openUpdateModal', () => cb());
}

export async function nativeStartBackgroundUpdateDownload(opts: {
  mode: NativeUpdateDownloadMode;
  version: string;
  url: string;
  expectedSha256?: string;
  targetSha256?: string;
  fallbackUrl?: string;
  fallbackSha256?: string;
  fullSize?: number;
  patchSize?: number;
  minNativeVersionCode?: number;
  autoLaunchOnReady?: boolean;
}): Promise<{ started: boolean; state: NativeUpdateDownloadState }> {
  const updater = getCap()?.Plugins?.TympAppUpdater;
  if (!isCapacitorNative() || !updater?.startBackgroundDownload) {
    throw new Error('当前客户端版本暂不支持原生后台下载服务，请升级至最新版本');
  }
  return await updater.startBackgroundDownload(opts);
}

export async function nativeGetUpdateDownloadStatus(): Promise<NativeUpdateDownloadState | null> {
  const updater = getCap()?.Plugins?.TympAppUpdater;
  if (!isCapacitorNative() || !updater?.getDownloadStatus) return null;
  try {
    return await updater.getDownloadStatus();
  } catch {
    return null;
  }
}

export async function nativeApplyReadyWebBundle(): Promise<{ ok: boolean; version: string; path: string }> {
  const updater = getCap()?.Plugins?.TympAppUpdater;
  if (!isCapacitorNative() || !updater?.applyReadyWebBundle) {
    throw new Error('当前客户端不支持应用已暂存的前端热更新');
  }
  return await updater.applyReadyWebBundle();
}

export async function nativeDownloadAndInstallApk(opts: {
  url: string;
  version: string;
  expectedSha256?: string;
}): Promise<ApkInstallResult> {
  const updater = getCap()?.Plugins?.TympAppUpdater;
  if (!updater?.downloadAndInstallApk) {
    throw new Error('当前环境不支持应用内 APK 安装，请点击「浏览器打开下载」');
  }
  return await updater.downloadAndInstallApk(opts);
}

export async function nativeCancelApkDownload(): Promise<void> {
  const updater = getCap()?.Plugins?.TympAppUpdater;
  if (!updater?.cancelDownload) return;
  try {
    await updater.cancelDownload();
  } catch {
    // ignore
  }
}

export async function nativeOpenInstallPermissionSettings(): Promise<void> {
  const updater = getCap()?.Plugins?.TympAppUpdater;
  if (!updater?.openInstallPermissionSettings) return;
  await updater.openInstallPermissionSettings();
}

export async function nativeInstallDownloadedApk(
  fileName?: string
): Promise<'installer_launched' | 'need_install_permission'> {
  const updater = getCap()?.Plugins?.TympAppUpdater;
  if (!updater?.installDownloadedApk) {
    throw new Error('当前环境不支持调用系统安装器');
  }
  const res = await updater.installDownloadedApk(fileName ? { fileName } : {});
  return res.status;
}

export async function openExternalHttpsUrl(url: string): Promise<void> {
  let isAllowedUrl = false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:') {
      isAllowedUrl = Boolean(parsed.hostname);
    } else if (
      parsed.protocol === 'http:' &&
      parsed.hostname === '154.8.155.71' &&
      parsed.port === '27865' &&
      parsed.pathname.startsWith('/api/v1/releases/')
    ) {
      isAllowedUrl = true;
    }
  } catch {
    isAllowedUrl = false;
  }
  if (!url || !isAllowedUrl) {
    throw new Error('仅允许打开 HTTPS 或官方服务器分发链接');
  }
  const updater = getCap()?.Plugins?.TympAppUpdater;
  if (isCapacitorNative() && updater?.openExternalUrl) {
    await updater.openExternalUrl({ url });
    return;
  }
  if (isDesktopUpdateSupported()) {
    await desktopOpenExternalUrl(url);
    return;
  }
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

export async function exitCapacitorApp(): Promise<void> {
  const exitApp = getCap()?.Plugins?.App?.exitApp;
  if (typeof exitApp !== 'function') return;
  try {
    await Promise.resolve(exitApp());
  } catch {
    // ignore exitApp failure
  }
}

export function subscribeNetworkStatus(cb: (s: { connected: boolean; connectionType: string }) => void): () => void {
  let removed = false;
  const unsubCap = attachCapListener<{ connected: boolean; connectionType: string }>(
    getCap()?.Plugins?.Network,
    'networkStatusChange',
    (s) => {
      if (!removed) cb(s);
    }
  );
  const onWin = () => {
    void getNetworkStatus().then((s) => {
      if (!removed) cb(s);
    });
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('online', onWin);
    window.addEventListener('offline', onWin);
  }
  return () => {
    removed = true;
    unsubCap();
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', onWin);
      window.removeEventListener('offline', onWin);
    }
  };
}

/**
 * Stores sensitive server tokens in EncryptedSharedPreferences/Keychain on native builds
 * (`TympSecureStorage` / Capacitor Preferences fallback) and session memory on Web PWA.
 */
const memSecretStore = new Map<string, string>();

export async function secureSet(key: string, value: string): Promise<void> {
  memSecretStore.set(key, value);
  const plugins = getCap()?.Plugins;
  if (isCapacitorNative() && plugins?.TympSecureStorage) {
    await plugins.TympSecureStorage.set({ key, value });
    return;
  }
  if (isCapacitorNative() && plugins?.Preferences) {
    await plugins.Preferences.set({ key: `tymp_sec_${key}`, value });
    return;
  }
  try {
    sessionStorage.setItem(`tymp_sec_${key}`, value);
  } catch {
    // memory only
  }
}

export async function secureGet(key: string): Promise<string | null> {
  const plugins = getCap()?.Plugins;
  if (isCapacitorNative() && plugins?.TympSecureStorage) {
    const r = await plugins.TympSecureStorage.get({ key });
    if (r?.value !== null && r?.value !== undefined) {
      memSecretStore.set(key, r.value);
      return r.value;
    }
  }
  if (isCapacitorNative() && plugins?.Preferences) {
    const r = await plugins.Preferences.get({ key: `tymp_sec_${key}` });
    if (r?.value !== null && r?.value !== undefined) {
      memSecretStore.set(key, r.value);
      return r.value;
    }
  }
  if (memSecretStore.has(key)) return memSecretStore.get(key) ?? null;
  try {
    return sessionStorage.getItem(`tymp_sec_${key}`);
  } catch {
    return null;
  }
}

export async function secureRemove(key: string): Promise<void> {
  memSecretStore.delete(key);
  const plugins = getCap()?.Plugins;
  if (isCapacitorNative() && plugins?.TympSecureStorage) {
    await plugins.TympSecureStorage.remove({ key });
  }
  if (isCapacitorNative() && plugins?.Preferences) {
    await plugins.Preferences.remove({ key: `tymp_sec_${key}` });
  }
  try {
    sessionStorage.removeItem(`tymp_sec_${key}`);
  } catch {
    // ignore
  }
}

/**
 * Registers `.tymp` / MusicXML "Open With" file-open handler for Capacitor App intents
 * and PWA Launch Queue API (`window.launchQueue`).
 */
export function registerOpenWithHandler(onFile: (name: string, bytes: Uint8Array) => void): () => void {
  let disposed = false;
  let unsubCap: (() => void) | null = null;

  const handleUrl = async (url: string) => {
    if (!url || disposed) return;
    const plugins = getCap()?.Plugins;
    try {
      if (url.startsWith('content://') && plugins?.TympFileBridge?.readContentUri) {
        const res = await plugins.TympFileBridge.readContentUri({ uri: url });
        const bytes = base64ToBytes(res.base64);
        if (bytes.byteLength > 0) onFile(res.name || 'opened.tymp', bytes);
        return;
      }
      if (plugins?.Filesystem?.readFile) {
        const res = await plugins.Filesystem.readFile({ path: url });
        const bytes = base64ToBytes(res.data);
        const name = decodeURIComponent(url.split('/').pop() || 'opened.tymp');
        if (bytes.byteLength > 0) onFile(name, bytes);
      }
    } catch {
      // ignore unreadable intent
    }
  };

  const appPlugin = getCap()?.Plugins?.App;
  if (isCapacitorNative() && appPlugin) {
    try {
      if (typeof appPlugin.getLaunchUrl === 'function') {
        void Promise.resolve(appPlugin.getLaunchUrl())
          .then((r) => {
            if (r?.url) void handleUrl(r.url);
          })
          .catch(() => {});
      }
      unsubCap = attachCapListener<{ url?: string }>(appPlugin, 'appUrlOpen', (data) => {
        if (data?.url) void handleUrl(data.url);
      });
    } catch {
      // ignore Capacitor App listener error
    }
  }

  // PWA File Handling API (launchQueue)
  const lq = typeof window !== 'undefined'
    ? (window as unknown as { launchQueue?: { setConsumer: (fn: (p: { files?: Array<{ getFile: () => Promise<File> }> }) => void) => void } }).launchQueue
    : undefined;
  if (lq?.setConsumer) {
    lq.setConsumer((params) => {
      const f = params.files?.[0];
      if (!f || disposed) return;
      void f.getFile().then(async (file) => {
        const buf = new Uint8Array(await file.arrayBuffer());
        if (buf.byteLength > 0 && !disposed) onFile(file.name, buf);
      }).catch(() => {});
    });
  }

  return () => {
    disposed = true;
    unsubCap?.();
  };
}

// ==================== v1.5.0 Android SAF Custom Workspace Bridge ====================

export interface AndroidSafWorkspaceInfo {
  configured: boolean;
  treeUri?: string;
  displayName?: string;
  revoked?: boolean;
}

export function canUseAndroidSafWorkspace(): boolean {
  if (!isCapacitorNative() || getPlatformKind() !== 'android') return false;
  return Boolean(getCap()?.Plugins?.TympFileBridge?.pickWorkspaceDirectory);
}

export async function getAndroidSafWorkspace(): Promise<AndroidSafWorkspaceInfo> {
  const bridge = getCap()?.Plugins?.TympFileBridge;
  if (!bridge?.getWorkspaceDirectory) return { configured: false };
  try {
    return await bridge.getWorkspaceDirectory();
  } catch {
    return { configured: false };
  }
}

export async function pickAndroidSafWorkspace(): Promise<{ picked: boolean; treeUri?: string; displayName?: string }> {
  const bridge = getCap()?.Plugins?.TympFileBridge;
  if (!bridge?.pickWorkspaceDirectory) {
    throw new Error('当前环境不支持 Android 自定义工作区目录选择');
  }
  return bridge.pickWorkspaceDirectory();
}

export async function clearAndroidSafWorkspace(): Promise<void> {
  const bridge = getCap()?.Plugins?.TympFileBridge;
  if (!bridge?.clearWorkspaceDirectory) return;
  await bridge.clearWorkspaceDirectory();
}

export async function listAndroidSafFiles(): Promise<
  Array<{ name: string; path: string; isDir: boolean; size: number; modTime: string; isScore: boolean }>
> {
  const bridge = getCap()?.Plugins?.TympFileBridge;
  if (!bridge?.listTreeFiles) return [];
  const res = await bridge.listTreeFiles();
  return Array.isArray(res?.files) ? res.files : [];
}

export async function readAndroidSafFile(
  relPath: string
): Promise<{ found: boolean; content?: string; size?: number; modTime?: string }> {
  const bridge = getCap()?.Plugins?.TympFileBridge;
  if (!bridge?.readTreeFile) return { found: false };
  return bridge.readTreeFile({ path: relPath });
}

export async function writeAndroidSafFile(
  relPath: string,
  content: string
): Promise<{ ok: boolean; size: number; modTime: string }> {
  const bridge = getCap()?.Plugins?.TympFileBridge;
  if (!bridge?.writeTreeFile) {
    throw new Error('当前环境不支持 SAF 写入');
  }
  return bridge.writeTreeFile({ path: relPath, content });
}

export async function deleteAndroidSafFile(relPath: string): Promise<boolean> {
  const bridge = getCap()?.Plugins?.TympFileBridge;
  if (!bridge?.deleteTreeFile) return false;
  const res = await bridge.deleteTreeFile({ path: relPath });
  return Boolean(res?.deleted);
}

// ==================== v1.5.4 Android Native Client-Side SVS Bridge ====================

export function hasNativeAndroidSvs(): boolean {
  return Boolean(getCap()?.Plugins?.TympSvs?.getStatus);
}

export function getNativeAndroidSvsPlugin() {
  return getCap()?.Plugins?.TympSvs ?? null;
}

export function convertCapacitorFileSrc(filePath: string): string {
  const cap = getCap();
  if (cap?.convertFileSrc) {
    return cap.convertFileSrc(filePath);
  }
  const normalized = filePath.startsWith('/') ? filePath : `/${filePath}`;
  return `https://localhost/_capacitor_file_${normalized}`;
}

export function addNativeSvsProgressListener(
  cb: (ev: import('../api/types').SvsInstallProgress) => void
): () => void {
  const plugin = getCap()?.Plugins?.TympSvs;
  return attachCapListener(plugin, 'svsInstallProgress', cb);
}
