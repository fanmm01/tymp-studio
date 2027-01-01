import { describeKey, isPlayKey } from './editor/gridKeys';
import React, { Suspense, lazy, useEffect, useRef, useState } from 'react';
import {
  ArrowUpDown,
  Check,
  Code2,
  Eye,
  Ghost,
  Keyboard,
  Layers,
  Lock,
  Moon,
  Play,
  Plus,
  Search,
  Sun,
  Volume2,
  VolumeX,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { api, desktopCloud, desktopWindow, engineController, isWailsDesktop, subscribeEvents, type EngineMode } from './api/client';
import type { DesktopCloudStatus } from './api/types';
import { audioEngine } from './audio/AudioEngine';
import { getActiveKeyAtCol, getTempoInfoAtCol } from './audio/tempoMap';
import { OctaveGridEditor } from './canvas/OctaveGridEditor';
import type { TouchSelectMode } from './canvas/touchGestureController';
import { AiDrawer } from './components/AiDrawer';
import { BottomDrawer } from './components/BottomDrawer';
import { FindReplaceBar } from './components/FindReplaceBar';
import { LeftSidebar } from './components/LeftSidebar';
import { MobileNotationKeypad } from './components/MobileNotationKeypad';
import { LoginScreen, StudioModals } from './components/Modals';
import { RawSplitPane } from './components/RawSplitPane';
import { TopBar } from './components/TopBar';
import { VirtualPianoBar } from './components/VirtualPianoBar';
import { noteSourceCol } from './editor/auxTransaction';
import { colToMeasureBeat } from './editor/beatNavigation';
import { selectionStats } from './editor/selectionModel';
import { usePanelSizes } from './hooks/usePanelSizes';
import { shouldShowVirtualKeypad, useViewportMode, type LayoutTier } from './hooks/useViewportMode';
import {
  exitCapacitorApp,
  getPlatformKind,
  isCapacitorNative,
  keepAwake,
  nativeConfirmBundleHealthy,
  registerOpenWithHandler,
  subscribeCapacitorAppStateChange,
  subscribeCapacitorBackButton,
  subscribeNativeOpenUpdateModal,
  subscribeNativeUpdateDownloadState,
  subscribeNetworkStatus,
  syncNativeStatusBar,
} from './platform/mobileBridge';
import {
  desktopGetUpdateStatus,
  isDesktopUpdateSupported,
  subscribeDesktopUpdateProgress,
} from './platform/desktopUpdaterBridge';
import { CrashRecoveryPanel } from './components/CrashRecoveryPanel';
import { inspectSvpBytes, type SvpImportOptions, type SvpInspectResult } from './import/svpToTymp';
import { shouldAutoCheckNow } from './platform/appUpdater';

const LazySvpImportModal = lazy(() => import('./components/modals/SvpImportModal'));

interface PendingSvpImport {
  source: 'desktop' | 'file';
  absPath?: string;
  file?: File;
  inspect: SvpInspectResult;
}
import { getPresetMeta, subscribeSystemColorScheme } from './themes/themeCatalog';
import { useStudioStore } from './store/studioStore';

class MinimalFallbackBoundary extends React.Component<
  { error: Error; onRecover: () => void; children: React.ReactNode },
  { innerErr: Error | null }
> {
  state: { innerErr: Error | null } = { innerErr: null };
  static getDerivedStateFromError(innerErr: Error) {
    return { innerErr };
  }
  render() {
    if (this.state.innerErr) {
      return (
        <div style={{ padding: 24, color: '#e5e7eb', background: '#0f1117', height: '100%', overflow: 'auto' }}>
          <h2 style={{ margin: '0 0 10px', color: '#f87171' }}>Tymp Studio 界面渲染异常</h2>
          <pre style={{ background: '#1a1f2c', padding: 12, borderRadius: 8, overflow: 'auto', fontSize: 12 }}>
            {this.props.error.message}
          </pre>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 12 }}>
            <button type="button" onClick={this.props.onRecover}>尝试恢复界面</button>
            <a href="https://gitee.com/fan-yixu/tymp-studio/releases" target="_blank" rel="noopener noreferrer" style={{ color: '#60a5fa' }}>
              前往 Gitee 下载更新
            </a>
            <a href="https://github.com/fanmm01/tymp-studio/releases" target="_blank" rel="noopener noreferrer" style={{ color: '#60a5fa' }}>
              前往 GitHub 下载更新
            </a>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { err: Error | null }
> {
  state: { err: Error | null } = { err: null };
  static getDerivedStateFromError(err: Error) {
    return { err };
  }
  render() {
    if (this.state.err) {
      const err = this.state.err;
      const recover = () => this.setState({ err: null });
      return (
        <MinimalFallbackBoundary error={err} onRecover={recover}>
          <CrashRecoveryPanel error={err} onRecover={recover} />
        </MinimalFallbackBoundary>
      );
    }
    return this.props.children;
  }
}

const StudioInner: React.FC = () => {
  const viewport = useViewportMode();
  const isPhone = viewport.layoutTier === 'phone';
  const isTablet = viewport.layoutTier === 'tablet';
  const isOverlayTier = isPhone || isTablet;
  const [touchSelectMode, setTouchSelectMode] = useState<TouchSelectMode>('normal');
  const [keypadCollapsed, setKeypadCollapsed] = useState(false);
  const [engineMode, setEngineMode] = useState<EngineMode>(() => engineController.getMode());
  const [subscriptionKey, setSubscriptionKey] = useState<string>(() => engineController.getSubscriptionKey());
  const [pendingSyncCount, setPendingSyncCount] = useState(() => engineController.getPendingSyncCount());
  const [cloudStatus, setCloudStatus] = useState<DesktopCloudStatus | null>(null);
  const lastCloudExpiredToastRef = useRef(false);
  const lastDesktopVerifyRef = useRef(0);
  const lastSessionVerifyRef = useRef(0);
  const closingInFlightRef = useRef(false);
  const mountedTierInitRef = useRef(false);
  const prevTierRef = useRef<LayoutTier>(viewport.layoutTier);
  const editorSplitRef = useRef<HTMLDivElement>(null);
  const isDesktopApp = isWailsDesktop();

  useEffect(() => {
    document.documentElement.dataset.platform = isDesktopApp ? 'desktop' : 'web';
  }, [isDesktopApp]);

  useEffect(() => {
    void engineController.refreshPendingCount();
    return engineController.onChange(() => {
      setEngineMode(engineController.getMode());
      setSubscriptionKey(engineController.getSubscriptionKey());
      setPendingSyncCount(engineController.getPendingSyncCount());
      const doc = useStudioStore.getState();
      if (doc.saveState === '已本地保存，等待同步') {
        if (engineController.getConflicts().some(c => c.path === doc.filePath))
          useStudioStore.setState({ saveState: '存在冲突' });
        else if (!engineController.getPendingSyncCount()) useStudioStore.setState({ saveState: '已保存' });
      }
    });
  }, []);

  const booted = useStudioStore((s) => s.booted);
  const systemWsRoot = useStudioStore((s) => s.system?.workspaceRoot ?? '');

  // Android Web OTA watchdog: confirm bundle healthy ONLY after main UI boots cleanly and settles without uncaught errors
  useEffect(() => {
    if (!booted || !isCapacitorNative()) return;
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    const timer = window.setTimeout(() => {
      if (!cancelled) {
        void nativeConfirmBundleHealthy();
      }
    }, 1500);
    window.addEventListener('error', cancel);
    window.addEventListener('unhandledrejection', cancel);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      window.removeEventListener('error', cancel);
      window.removeEventListener('unhandledrejection', cancel);
    };
  }, [booted]);

  useEffect(() => {
    if (!booted || !isWailsDesktop()) return;
    let alive = true;
    const handleStatusUpdate = (st: DesktopCloudStatus) => {
      if (!alive) return;
      setCloudStatus(st);
      useStudioStore.getState().setDesktopCloudStatus(st);
      if (st.sessionExpired && !st.connected) {
        if (!lastCloudExpiredToastRef.current) {
          lastCloudExpiredToastRef.current = true;
          useStudioStore
            .getState()
            .showToast('云端登录已过期，已自动退出云端连接，请重新登录', 'warn');
        }
      } else if (st.connected) {
        lastCloudExpiredToastRef.current = false;
      }
    };
    // Reads local 127.0.0.1:0 loopback config first; ONLY probes remote server when locally marked connected.
    void desktopCloud
      .status()
      .then((st) => {
        handleStatusUpdate(st);
        if (alive && st.connected) {
          lastDesktopVerifyRef.current = Date.now();
          void desktopCloud.verify().then(handleStatusUpdate).catch(() => {});
        }
      })
      .catch(() => { /* ignore */ });
    const unsub = desktopCloud.onChange(handleStatusUpdate);

    // Re-verify desktop cloud session when returning focus (throttled >= 60s, zero calls when disconnected)
    const maybeVerifyDesktop = () => {
      if (!alive || document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastDesktopVerifyRef.current < 60_000) return;
      lastDesktopVerifyRef.current = now;
      void desktopCloud.verify().then(handleStatusUpdate).catch(() => {});
    };
    window.addEventListener('focus', maybeVerifyDesktop);
    document.addEventListener('visibilitychange', maybeVerifyDesktop);
    return () => {
      alive = false;
      unsub();
      window.removeEventListener('focus', maybeVerifyDesktop);
      document.removeEventListener('visibilitychange', maybeVerifyDesktop);
    };
  }, [booted, systemWsRoot]);

  // Mobile/Web: listen for global 401 session expiry + re-verify on foreground/focus/reconnect
  useEffect(() => {
    if (isWailsDesktop()) return;
    const unsubExpired = engineController.onSessionExpired((ev) => {
      void useStudioStore.getState().handleSessionExpired(ev.reason);
    });
    const maybeVerify = (force = false) => {
      if (document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (!force && now - lastSessionVerifyRef.current < 30_000) return;
      lastSessionVerifyRef.current = now;
      void useStudioStore.getState().verifyActiveSession();
    };
    const onFocus = () => maybeVerify(false);
    const onVis = () => {
      if (document.visibilityState === 'visible') maybeVerify(false);
      else useStudioStore.getState().saveInBackground();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVis);
    let wasOnline = typeof navigator === 'undefined' ? true : navigator.onLine;
    const unsubNet = subscribeNetworkStatus((net) => {
      if (net.connected && !wasOnline) {
        maybeVerify(true);
      }
      wasOnline = net.connected;
    });
    // Capacitor App foreground resume hook (supports sync native-bridge handles & async Promises)
    const unsubCapApp = subscribeCapacitorAppStateChange((st) => {
      if (st?.isActive) maybeVerify(false);
      else useStudioStore.getState().saveInBackground();
    });
    return () => {
      unsubExpired();
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVis);
      unsubNet();
      unsubCapApp();
    };
  }, []);

  // Startup auto-update check on Android APK and Windows Wails Desktop (server-first -> Gitee -> GitHub, throttled 12h)
  useEffect(() => {
    if (!booted) return;
    const isDesktop = isWailsDesktop();
    const isAndroid = isCapacitorNative() && getPlatformKind() === 'android';
    if (!isDesktop && !isAndroid) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    const st = useStudioStore.getState();
    if (!shouldAutoCheckNow(st.appUpdatePrefs)) return;
    const timer = window.setTimeout(() => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      void useStudioStore.getState().checkAppUpdate({ manual: false, openModalOnUpdate: true });
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [booted]);

  // Global background update download listener (Desktop Go + Android Foreground Service)
  // Keeps progress alive across AppUpdateModal close/reopen and notifies user upon completion.
  useEffect(() => {
    if (!booted) return;
    const isDesktop = isDesktopUpdateSupported();
    const isAndroid = isCapacitorNative() && getPlatformKind() === 'android';
    if (!isDesktop && !isAndroid) return;

    void useStudioStore.getState().syncAppUpdateDownloadStatus();
    const cleanups: Array<() => void> = [];

    if (isDesktop) {
      cleanups.push(
        subscribeDesktopUpdateProgress((ev) => {
          const st = useStudioStore.getState();
          const prevActive = st.appUpdateDownload.active;
          if (ev.phase === 'connecting' || ev.phase === 'downloading' || ev.phase === 'verifying') {
            st.setAppUpdateDownload({
              active: true,
              platform: 'desktop',
              mode: 'desktop',
              phase: ev.phase,
              downloaded: ev.downloaded,
              total: ev.total,
              percent: ev.percent,
              fileName: ev.fileName || st.appUpdateDownload.fileName,
              version: ev.version || st.appUpdateDownload.version,
              resumed: Boolean(ev.resumed),
              error: '',
            });
          } else if (ev.phase === 'ready') {
            void desktopGetUpdateStatus().then((snap) => {
              const cur = useStudioStore.getState();
              const rf = snap?.readyFile ?? null;
              cur.setAppUpdateDownload({
                active: false,
                platform: 'desktop',
                mode: 'desktop',
                phase: 'ready',
                downloaded: ev.downloaded,
                total: ev.total,
                percent: 100,
                fileName: rf?.fileName || ev.fileName || cur.appUpdateDownload.fileName,
                version: rf?.version || ev.version || cur.appUpdateDownload.version,
                bytes: rf?.bytes ?? ev.downloaded,
                sha256: rf?.sha256 ?? '',
                sha256Verified: Boolean(rf?.sha256Verified),
                readyKind: rf?.kind ?? 'installer',
                readyDesktopFile: rf,
                error: '',
              });
              if (prevActive && cur.modal !== 'app-update') {
                const verLabel = rf?.version || ev.version || cur.appUpdateResult?.latestVersion || '';
                cur.showToast(
                  `v${verLabel} 安装包已在后台下载并校验完成，点击顶栏更新按钮即可安装`,
                  'success'
                );
              }
            });
          } else if (ev.phase === 'error') {
            st.setAppUpdateDownload({
              active: false,
              phase: 'error',
              error: ev.error || '后台下载失败',
            });
            if (prevActive && st.modal !== 'app-update') {
              st.showToast('后台下载更新失败，请点击顶栏更新按钮查看详情', 'warn');
            }
          } else if (ev.phase === 'cancelled') {
            st.setAppUpdateDownload({ active: false, phase: 'cancelled', error: '' });
          }
        })
      );
    }

    if (isAndroid) {
      cleanups.push(
        subscribeNativeUpdateDownloadState((snap) => {
          const st = useStudioStore.getState();
          const prevActive = st.appUpdateDownload.active;
          st.applyNativeDownloadSnapshot(snap);
          if (prevActive && !snap.active && (snap.phase === 'ready' || snap.phase === 'need_permission')) {
            if (st.modal !== 'app-update') {
              const ver = snap.version || st.appUpdateResult?.latestVersion || '';
              const label = snap.readyKind === 'web-ota' ? '前端热更新' : '安装包';
              st.showToast(`v${ver} ${label}已在后台准备就绪，点击顶栏即可应用`, 'success');
            }
          } else if (prevActive && !snap.active && snap.phase === 'error' && st.modal !== 'app-update') {
            st.showToast('后台更新下载失败，请点击顶栏更新按钮查看详情', 'warn');
          }
        })
      );
      cleanups.push(
        subscribeNativeOpenUpdateModal(() => {
          void useStudioStore.getState().syncAppUpdateDownloadStatus();
          useStudioStore.getState().setModal('app-update');
        })
      );
      cleanups.push(
        subscribeCapacitorAppStateChange((state) => {
          if (state.isActive) {
            void useStudioStore.getState().syncAppUpdateDownloadStatus();
          }
        })
      );
    }

    return () => {
      cleanups.forEach((fn) => fn());
    };
  }, [booted]);
  const playing = useStudioStore((s) => s.playing);
  const tempoScale = useStudioStore((s) => s.tempoScale);
  const theme = useStudioStore((s) => s.theme);
  const themeMode = useStudioStore((s) => s.themeMode);
  const themePreset = useStudioStore((s) => s.themePreset);
  const lightThemePreset = useStudioStore((s) => s.lightThemePreset);
  const darkThemePreset = useStudioStore((s) => s.darkThemePreset);
  const toggleTheme = useStudioStore((s) => s.toggleTheme);
  const syncSystemTheme = useStudioStore((s) => s.syncSystemTheme);
  const rightTab = useStudioStore((s) => s.rightTab);
  const bottomTab = useStudioStore((s) => s.bottomTab);
  const toggleLeft = useStudioStore((s) => s.toggleLeft);
  const setRightTab = useStudioStore((s) => s.setRightTab);
  const auth = useStudioStore((s) => s.auth);
  const ast = useStudioStore((s) => s.ast);
  const caret = useStudioStore((s) => s.caret);
  const selections = useStudioStore((s) => s.selections);
  const filePath = useStudioStore((s) => s.filePath);
  const dirty = useStudioStore((s) => s.dirty);
  const editMode = useStudioStore((s) => s.editMode);
  const keys = useStudioStore((s) => s.gridKeys);
  const pitchMode = useStudioStore((s) => s.pitchMode);
  const auxMode = useStudioStore((s) => s.auxMode);
  const shiftTabPreset = useStudioStore((s) => s.shiftTabPreset);
  const globalOctaveLock = useStudioStore((s) => s.globalOctaveLock);
  const showGhostNotes = useStudioStore((s) => s.showGhostNotes);
  const showRawSplit = useStudioStore((s) => s.showRawSplit);
  const lyricEditSession = useStudioStore((s) => s.lyricEditSession);
  const typingAudition = useStudioStore((s) => s.typingAudition);
  const cantoneseToneLint = useStudioStore((s) => s.cantoneseToneLint);
  const showVirtualPiano = useStudioStore((s) => s.showVirtualPiano);
  const colWidth = useStudioStore((s) => s.colWidth);
  const showLeft = useStudioStore((s) => s.showLeft);
  const parseError = useStudioStore((s) => s.parseError);
  const toast = useStudioStore((s) => s.toast);
  const proposals = useStudioStore((s) => s.proposals);
  const activeDiffProposalId = useStudioStore((s) => s.activeDiffProposalId);

  const boot = useStudioStore((s) => s.boot);
  const handleAiEvent = useStudioStore((s) => s.handleAiEvent);
  const applyExternalReload = useStudioStore((s) => s.applyExternalReload);
  const toggleEditMode = useStudioStore((s) => s.toggleEditMode);
  const setPitchMode = useStudioStore((s) => s.setPitchMode);
  const setAuxMode = useStudioStore((s) => s.setAuxMode);
  const setShiftTabPreset = useStudioStore((s) => s.setShiftTabPreset);
  const toggleGlobalOctaveLock = useStudioStore((s) => s.toggleGlobalOctaveLock);
  const toggleGhostNotes = useStudioStore((s) => s.toggleGhostNotes);
  const toggleRawSplit = useStudioStore((s) => s.toggleRawSplit);
  const toggleTypingAudition = useStudioStore((s) => s.toggleTypingAudition);
  const toggleCantoneseToneLint = useStudioStore((s) => s.toggleCantoneseToneLint);
  const toggleVirtualPiano = useStudioStore((s) => s.toggleVirtualPiano);
  const setFindBarMode = useStudioStore((s) => s.setFindBarMode);
  const setColWidth = useStudioStore((s) => s.setColWidth);
  const setBottomTab = useStudioStore((s) => s.setBottomTab);
  const setModal = useStudioStore((s) => s.setModal);
  const refreshFiles = useStudioStore((s) => s.refreshFiles);
  const loadOpenedResult = useStudioStore((s) => s.loadOpenedResult);
  const guardUnsavedChanges = useStudioStore((s) => s.guardUnsavedChanges);
  const flushPendingMeta = useStudioStore((s) => s.flushPendingMeta);
  const handleWorkspaceChangedExternal = useStudioStore((s) => s.handleWorkspaceChangedExternal);
  const showToast = useStudioStore((s) => s.showToast);
  const acceptProposal = useStudioStore((s) => s.acceptProposal);
  const rejectProposal = useStudioStore((s) => s.rejectProposal);
  const auditionDiff = useStudioStore((s) => s.auditionDiff);
  const requestGridFocus = useStudioStore((s) => s.requestGridFocus);

  const importInputRef = useRef<HTMLInputElement>(null);
  const [pendingSvpImport, setPendingSvpImport] = useState<PendingSvpImport | null>(null);
  const [svpImporting, setSvpImporting] = useState(false);

  const {
    sizes: panelSizes,
    draggingKey,
    resetPanel,
    startLeftResize,
    startRightResize,
    startBottomResize,
    startRawResize,
  } = usePanelSizes(viewport.width, viewport.height, {
    left: showLeft && !isOverlayTier,
    right: rightTab === 'ai' && !isOverlayTier,
  });

  useEffect(() => {
    void boot();
  }, [boot]);

  // Initial mount: maximize canvas room on compact desktops (<1280 collapses AI) and overlay tiers (<=1120 collapses both).
  // Live resize: only collapse open docked drawers when crossing downward from desktop -> tablet/phone.
  useEffect(() => {
    const st = useStudioStore.getState();
    if (!mountedTierInitRef.current) {
      mountedTierInitRef.current = true;
      prevTierRef.current = viewport.layoutTier;
      if (isOverlayTier) {
        if (st.showLeft) st.toggleLeft();
        if (st.rightTab !== null) st.setRightTab(null);
      } else if (viewport.width < 1280 && st.rightTab !== null) {
        st.setRightTab(null);
      }
      return;
    }
    const prevTier = prevTierRef.current;
    prevTierRef.current = viewport.layoutTier;
    if (prevTier === 'desktop' && isOverlayTier) {
      if (st.showLeft) st.toggleLeft();
      if (st.rightTab !== null) st.setRightTab(null);
    }
  }, [isOverlayTier, viewport.layoutTier, viewport.width]);

  // Auto-collapse virtual notation keypad when a physical Bluetooth/USB keyboard is used
  useEffect(() => {
    if (viewport.hasHardwareKeyboard) {
      setKeypadCollapsed(true);
    }
  }, [viewport.hasHardwareKeyboard]);

  // Keep screen awake during playback + bind MediaSession lockscreen/headset controls
  useEffect(() => {
    void keepAwake(playing);
  }, [playing]);

  useEffect(() => {
    audioEngine.bindMediaSessionControls({
      onToggle: () => useStudioStore.getState().togglePlay(),
      onStop: () => useStudioStore.getState().stopPlay(),
      onSeekDelta: (dCol) => {
        const st = useStudioStore.getState();
        st.seekPlay(Math.max(0, Math.floor(st.playCol) + dCol));
      },
    });
  }, []);

  // Live-follow OS/Android system color scheme when themeMode === 'system'
  useEffect(() => {
    return subscribeSystemColorScheme((scheme) => {
      syncSystemTheme(scheme);
    });
  }, [syncSystemTheme]);

  // Sync mobile status bar, bottom gesture bar & Android edge-to-edge inset background
  const isLoginView = Boolean(auth?.authEnabled && !auth.authenticated);
  useEffect(() => {
    const activeMeta = getPresetMeta(themePreset);
    const lightMeta = getPresetMeta(lightThemePreset);
    const darkMeta = getPresetMeta(darkThemePreset);
    const bg = isLoginView ? activeMeta.frameColor : activeMeta.panelColor;
    void syncNativeStatusBar(theme, {
      backgroundColor: bg,
      navBackgroundColor: bg,
      mode: themeMode,
      lightBg: lightMeta.panelColor,
      lightNavBg: lightMeta.panelColor,
      darkBg: darkMeta.panelColor,
      darkNavBg: darkMeta.panelColor,
    });
  }, [theme, themeMode, themePreset, lightThemePreset, darkThemePreset, isLoginView]);

  // PWA Service Worker update notification toast
  useEffect(() => {
    const onSw = () => {
      showToast('检测到新版本 Tymp Studio，刷新页面即可更新', 'info');
    };
    window.addEventListener('tymp:sw-update', onSw);
    return () => window.removeEventListener('tymp:sw-update', onSw);
  }, [showToast]);

  // Handle "Open With" (.tymp / .svp / .musicxml) from Android Intent / iOS Document / PWA launchQueue
  useEffect(() => {
    if (!booted) return;
    return registerOpenWithHandler((name, bytes) => {
      void (async () => {
        try {
          const ok = await guardUnsavedChanges(`打开外部文件 ${name}`);
          if (!ok) return;
          const copy = new Uint8Array(bytes.byteLength);
          copy.set(bytes);
          const f = new File([copy], name);
          if (name.toLowerCase().endsWith('.svp')) {
            const inspect = inspectSvpBytes(copy, name);
            setPendingSvpImport({ source: 'file', file: f, inspect });
            return;
          }
          await flushPendingMeta();
          const res = await api.importUpload(f);
          await refreshFiles();
          loadOpenedResult(res.file);
          showToast(`已打开外部文件: ${res.file.path}`, 'success');
        } catch (ex) {
          showToast(`打开外部文件失败: ${ex instanceof Error ? ex.message : String(ex)}`, 'danger');
        }
      })();
    });
  }, [booted, flushPendingMeta, guardUnsavedChanges, loadOpenedResult, refreshFiles, showToast]);

  useEffect(() => {
    if (!booted) return;
    if (auth?.authEnabled && !auth.authenticated) return;
    let disposed = false;
    const unsub = subscribeEvents({
      onAi: (ev) => { if (!disposed) handleAiEvent(ev); },
      onFileChanged: (info) => { if (!disposed) void applyExternalReload(info.path, info.source, info.sha256); },
      onWorkspaceChanged: (info) => { if (!disposed) void handleWorkspaceChangedExternal(info?.root ?? ''); },
      onCloudStatus: (st) => { if (!disposed) desktopCloud.emitStatus(st); },
      onRequestClose: () => {
        if (disposed || closingInFlightRef.current) return;
        closingInFlightRef.current = true;
        void (async () => {
          try {
            const st = useStudioStore.getState();
            if (!st.dirty) {
              await st.flushPendingMeta({ keepalive: true });
              await desktopWindow.confirmClose();
              return;
            }
            const ok = await st.guardUnsavedChanges('退出 Tymp Studio');
            if (!ok) return;
            await useStudioStore.getState().flushPendingMeta({ keepalive: true });
            await desktopWindow.confirmClose();
          } finally {
            closingInFlightRef.current = false;
          }
        })();
      },
    });
    return () => {
      disposed = true;
      unsub();
    };
  }, [booted, subscriptionKey, auth?.authEnabled, auth?.authenticated, handleAiEvent, applyExternalReload, handleWorkspaceChangedExternal]);

  // Sync live dirty state to Wails desktop Go host so native X / Alt+F4 triggers the unsaved exit dialog
  useEffect(() => {
    if (!isWailsDesktop() || !booted) return;
    void desktopWindow.setDirtyState(dirty, filePath).catch(() => {});
  }, [booted, dirty, filePath]);

  // Android native hardware/gesture back button unsaved exit guard
  useEffect(() => {
    if (isWailsDesktop()) return;
    return subscribeCapacitorBackButton(() => {
      const st = useStudioStore.getState();
      if (st.unsavedPrompt) {
        st.resolveUnsavedPrompt('cancel');
        return;
      }
      if (st.modal) {
        st.setModal(null);
        return;
      }
      if (closingInFlightRef.current) return;
      closingInFlightRef.current = true;
      void (async () => {
        try {
          if (st.dirty) {
            const ok = await st.guardUnsavedChanges('退出 Tymp Studio');
            if (!ok) return;
          }
          await useStudioStore.getState().flushPendingMeta({ keepalive: true });
          await exitCapacitorApp();
        } finally {
          closingInFlightRef.current = false;
        }
      })();
    });
  }, []);

  // Flush pending sidecar metadata and guard tab close when dirty
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      const st = useStudioStore.getState();
      void st.flushPendingMeta({ keepalive: true });
      if (st.dirty) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  // Global shortcuts (Ctrl+K command palette + F5 / Alt+Space / Ctrl+Alt+Space play/pause)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        useStudioStore.getState().setModal('palette');
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        useStudioStore.getState().setFindBarMode('find');
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'h') {
        e.preventDefault();
        useStudioStore.getState().setFindBarMode('replace');
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'g') {
        e.preventDefault();
        useStudioStore.getState().setFindBarMode('goto');
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 't') {
        e.preventDefault();
        useStudioStore.getState().setModal('transpose');
        return;
      }
      if (isWailsDesktop() && (e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        void useStudioStore.getState().openExternalTympDesktop();
        return;
      }
      if (isWailsDesktop() && (e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void useStudioStore.getState().saveAsExternalTympDesktop();
        return;
      }
      const tag = (document.activeElement?.tagName || '').toLowerCase();
      const isProxy = (document.activeElement as HTMLElement | null)?.dataset?.tympGrid === '1';
      const inTextInput = !isProxy && (tag === 'input' || tag === 'textarea' || tag === 'select');
      if (inTextInput) return;

      const stNow = useStudioStore.getState();
      if (e.defaultPrevented || e.isComposing || stNow.modal || stNow.activeArtifact ||
          stNow.unsavedPrompt || stNow.saveConflict || (document.activeElement as HTMLElement)?.isContentEditable) return;
      if (isPlayKey(e)) {
        e.preventDefault();
        if (e.repeat) return;
        audioEngine.unlockFromGesture();
        stNow.togglePlay();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const handlePickImport = async () => {
    const proceed = await guardUnsavedChanges('导入乐谱');
    if (!proceed) return;
    if (isWailsDesktop() && window.go?.main?.DesktopApp?.PickImportFile && window.go?.main?.DesktopApp?.InspectSvpLocal) {
      try {
        const picked = await api.pickImportFileDesktop();
        if (!picked) return; // cancelled
        if (picked.toLowerCase().endsWith('.svp')) {
          const inspect = await api.inspectSvpDesktop(picked);
          setPendingSvpImport({ source: 'desktop', absPath: picked, inspect });
          return;
        }
        const res = window.go.main.DesktopApp.ImportLocalFilePath
          ? await api.importLocalFileDesktop(picked, '')
          : await api.pickAndImportDesktop('');
        if (!res || !res.file) return;
        await flushPendingMeta();
        await refreshFiles();
        loadOpenedResult(res.file);
        showToast(res.log || `导入成功: ${res.file.path}（${res.file.content.length} 字符）`, 'success');
      } catch (ex) {
        showToast(`导入失败: ${ex instanceof Error ? ex.message : String(ex)}`, 'danger');
      }
      return;
    }
    if (isWailsDesktop() && window.go?.main?.DesktopApp?.PickAndImportFile) {
      try {
        const res = await api.pickAndImportDesktop('');
        if (!res || !res.file) return; // cancelled
        await flushPendingMeta();
        await refreshFiles();
        loadOpenedResult(res.file);
        showToast(res.log || `导入成功: ${res.file.path}（${res.file.content.length} 字符）`, 'success');
      } catch (ex) {
        showToast(`导入失败: ${ex instanceof Error ? ex.message : String(ex)}`, 'danger');
      }
      return;
    }
    importInputRef.current?.click();
  };

  const handleConfirmSvpImport = async (opts: SvpImportOptions) => {
    const pending = pendingSvpImport;
    if (!pending) return;
    setSvpImporting(true);
    try {
      await flushPendingMeta();
      const res =
        pending.source === 'desktop' && pending.absPath
          ? await api.importSvpDesktop(pending.absPath, opts)
          : pending.file
          ? await api.importUpload(pending.file, opts.targetPath ?? '', '', opts)
          : null;
      if (!res || !res.file) {
        throw new Error('未返回有效的导入结果');
      }
      setPendingSvpImport(null);
      await refreshFiles();
      loadOpenedResult(res.file);
      showToast(res.log || `导入成功: ${res.file.path}`, 'success');
    } catch (ex) {
      showToast(`导入 .svp 失败: ${ex instanceof Error ? ex.message : String(ex)}`, 'danger');
    } finally {
      setSvpImporting(false);
    }
  };

  if (!booted) {
    return (
      <div style={{ width: '100%', height: '100%', display: 'grid', placeItems: 'center', color: 'var(--text-muted)' }}>
        正在连接 Tymp Studio 引擎…
      </div>
    );
  }

  if (auth?.authEnabled && !auth.authenticated) {
    return <LoginScreen />;
  }

  const activeProposal = proposals.find((p) => p.id === activeDiffProposalId && p.status === 'pending');
  const curVoice = ast?.voices?.find((v) => v.line === caret.line);
  const curRow = ast?.rows?.find((r) => r.line === caret.line);
  const curGrp = curRow ? ast?.groups?.find((g) => g.index === curRow.groupIdx) : undefined;
  const workIdx = curVoice?.workIdx ?? curGrp?.work ?? 0;
  const mb = colToMeasureBeat(ast, workIdx, caret.col);
  const curTempoInfo = getTempoInfoAtCol(ast, workIdx, caret.col);
  const curKeyInfo = getActiveKeyAtCol(ast, workIdx, caret.col);
  const curNote = curVoice?.notes?.find((n) => !n.isRest && noteSourceCol(n) === caret.col);
  const diagCount = ast?.diagnostics?.length ?? 0;
  const realVoiceCount = (ast?.voices ?? []).filter((v) => !v.isEmpty).length;
  const emptyVoiceCount = (ast?.voices ?? []).filter((v) => v.isEmpty).length;

  const afterToolbar = (fn: () => void) => (e: React.MouseEvent<HTMLButtonElement>) => {
    e.currentTarget.blur();
    fn();
    requestGridFocus();
  };

  return (
    <div className="studio-shell">
      <TopBar
        onPickImport={() => void handlePickImport()}
        engineMode={isWailsDesktop() ? undefined : engineMode}
        pendingSyncCount={pendingSyncCount}
        onOpenServerPair={isWailsDesktop() ? undefined : () => setModal('server-pair')}
        desktopCloud={
          isWailsDesktop() && cloudStatus
            ? {
                connected: cloudStatus.connected,
                enabled: cloudStatus.enabled,
                username: cloudStatus.username,
                conflictCount: cloudStatus.conflicts?.length ?? 0,
                serverUrl: cloudStatus.serverUrl,
                sessionExpired: Boolean(cloudStatus.sessionExpired),
              }
            : null
        }
        onOpenDesktopCloud={isWailsDesktop() ? () => setModal('desktop-cloud') : undefined}
      />

      <input
        ref={importInputRef}
        type="file"
        accept=".tymp,.txt,.svp,.musicxml,.xml,.mxl,.mid,.midi,.mscz,.mscx"
        style={{ display: 'none' }}
        onChange={async (e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (!f) return;
          try {
            const ok = await guardUnsavedChanges(`导入文件 ${f.name}`);
            if (!ok) return;
            if (f.name.toLowerCase().endsWith('.svp')) {
              const bytes = new Uint8Array(await f.arrayBuffer());
              const inspect = inspectSvpBytes(bytes, f.name);
              setPendingSvpImport({ source: 'file', file: f, inspect });
              return;
            }
            showToast(`正在导入 ${f.name}…`, 'info');
            await flushPendingMeta();
            const res = await api.importUpload(f);
            await refreshFiles();
            loadOpenedResult(res.file);
            showToast(res.log || `导入成功: ${res.file.path}（${res.file.content.length} 字符）`, 'success');
          } catch (ex) {
            showToast(`导入失败: ${ex instanceof Error ? ex.message : String(ex)}`, 'danger');
          }
        }}
      />

      {/* Editor Sub-toolbar */}
      <div
        className="editor-toolbar"
        onWheel={(e) => {
          const el = e.currentTarget;
          if (el.scrollWidth <= el.clientWidth) return;
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && e.deltaY !== 0) {
            el.scrollLeft += e.deltaY;
          }
        }}
      >
        <div className="topbar-group">
          <button
            className={`btn btn-sm ${editMode === 'aux-ins' ? 'btn-aux-active' : 'btn-active'}`}
            onClick={afterToolbar(toggleEditMode)}
            title="按 Insert 键切换：EDIT 记谱 / AUX-INS 机动行与单音歌词插入"
          >
            {editMode === 'aux-ins' ? (
              <>
                ● AUX-INS<span className="toolbar-label-wide"> 机动/歌词模式</span>
              </>
            ) : (
              <>
                ● EDIT<span className="toolbar-label-wide"> 记谱模式</span>
              </>
            )}
          </button>
          <button
            className="btn btn-sm btn-ghost-border"
            disabled={!filePath}
            onClick={() => setModal('add-track')}
            title="追加新段落组 / 新增主唱 / 和声 / 伴奏声部 (tympTools)"
          >
            <Plus size={12} /> 组/声部
          </button>
          <button
            className="btn btn-sm btn-ghost-border"
            disabled={!filePath}
            onClick={() => setModal('transpose')}
            title="原子移调与小节批量操作 (Ctrl+Shift+T)"
          >
            <ArrowUpDown size={12} /> 移调
          </button>
          <button
            className="btn btn-icon btn-sm btn-ghost-border"
            disabled={!filePath}
            onClick={() => setFindBarMode('find')}
            title="查找与替换 (Ctrl+F / Ctrl+H / Ctrl+G 跳小节)"
          >
            <Search size={12} />
          </button>
          <button
            className={`btn btn-sm ${showVirtualPiano ? 'btn-active' : 'btn-ghost-border'}`}
            disabled={!filePath}
            onClick={afterToolbar(toggleVirtualPiano)}
            title="切换虚拟琴键 / WebMIDI 硬件键盘步进录入"
          >
            <Keyboard size={12} /> 琴键
          </button>
          <button
            className={`btn btn-sm ${cantoneseToneLint ? 'btn-active' : 'btn-ghost-border'}`}
            disabled={!filePath}
            onClick={afterToolbar(toggleCantoneseToneLint)}
            title="实时粤语 0243 协音 / 倒字 / 入声过长检查"
          >
            粤语0243
          </button>
          <div className="divider-v" />
          <Eye size={13} color="var(--text-muted)" />
          <select
            className="sel-compact"
            value={pitchMode}
            onChange={(e) => { setPitchMode(e.target.value as typeof pitchMode); e.currentTarget.blur(); requestGridFocus(); }}
            title="垂直音高视图 (Ctrl+Shift+O)"
          >
            <option value="octave-band">八度阶梯 (绝对八度)</option>
            <option value="diatonic-roll">七声音阶轮廓</option>
            <option value="chromatic-roll">十二半音轮廓</option>
          </select>
          <Layers size={13} color="var(--text-muted)" style={{ marginLeft: 4 }} />
          <select
            className="sel-compact"
            value={auxMode}
            onChange={(e) => { setAuxMode(e.target.value as typeof auxMode); e.currentTarget.blur(); requestGridFocus(); }}
            title="多附加行智能显示 (Alt+A)"
          >
            <option value="auto">附加行: 自动折叠</option>
            <option value="expanded">附加行: 全部展开</option>
            <option value="compact">附加行: 紧凑角标</option>
          </select>
          <select
            className="sel-compact"
            value={shiftTabPreset}
            onChange={(e) => { setShiftTabPreset(e.target.value as typeof shiftTabPreset); e.currentTarget.blur(); requestGridFocus(); }}
            title="Shift+Tab 行为预设（默认：二/四/不规则拍跳 2 拍，3n 拍跳 3 拍）"
          >
            <option value="beat-group">Shift+Tab: 跳拍组 (2/3拍)</option>
            <option value="half-beat">Shift+Tab: 跳半拍</option>
            <option value="back-tab">Shift+Tab: 退一整拍</option>
          </select>
        </div>

        <div className="topbar-group">
          <button
            className={`btn btn-sm ${globalOctaveLock ? 'btn-active' : ''}`}
            onClick={afterToolbar(toggleGlobalOctaveLock)}
            title="全局统一八度标尺（所有声部共享相同 O 刻度）"
          >
            <Lock size={12} /> 锁八度
          </button>
          <button
            className={`btn btn-sm ${showGhostNotes ? 'btn-active' : ''}`}
            onClick={afterToolbar(toggleGhostNotes)}
            title="显示/隐藏标记与 @lN 展开的半透明虚影音符"
          >
            <Ghost size={12} /> 虚影
          </button>
          <button
            className={`btn btn-icon btn-sm ${typingAudition ? 'btn-active' : ''}`}
            onClick={afterToolbar(toggleTypingAudition)}
            title={typingAudition ? '键入即时发声：开' : '键入即时发声：关'}
          >
            {typingAudition ? <Volume2 size={13} /> : <VolumeX size={13} />}
          </button>
          <div className="divider-v" />
          <button className="btn btn-icon btn-sm" onClick={afterToolbar(() => setColWidth(colWidth - 2))} title="横向缩小">
            <ZoomOut size={13} />
          </button>
          <span style={{ fontFamily: 'var(--font-mono)', fontSize: 10.5, color: 'var(--text-muted)', minWidth: 28, textAlign: 'center' }}>
            {colWidth}px
          </span>
          <button className="btn btn-icon btn-sm" onClick={afterToolbar(() => setColWidth(colWidth + 2))} title="横向放大">
            <ZoomIn size={13} />
          </button>
          <div className="divider-v" />
          <button
            className={`btn btn-sm ${showRawSplit ? 'btn-active' : 'btn-ghost-border'}`}
            onClick={afterToolbar(toggleRawSplit)}
            title="切换原始 .tymp 源码对照分屏 (Ctrl+\)"
          >
            <Code2 size={12} /> 源码对照
          </button>
          {isOverlayTier && (
            <button
              className="btn btn-sm btn-ghost-border"
              onClick={afterToolbar(toggleTheme)}
              title="一键切换日间 / 夜间模式"
              data-testid="mobile-quick-theme-btn"
            >
              {theme === 'dark' ? <Sun size={12} /> : <Moon size={12} />}
              {theme === 'dark' ? '日间' : '夜间'}
            </button>
          )}
        </div>
      </div>

      {/* Main 3-Column Workbench */}
      <div className="workbench-body">
        {isOverlayTier && (showLeft || rightTab === 'ai' || (isPhone && bottomTab !== null)) && (
          <div
            className="drawer-backdrop"
            onClick={() => {
              if (showLeft) toggleLeft();
              if (rightTab === 'ai') setRightTab(null);
              if (isPhone && bottomTab !== null) setBottomTab(null);
            }}
          />
        )}
        {showLeft && (
          <LeftSidebar
            onPickImport={() => void handlePickImport()}
            width={!isOverlayTier ? panelSizes.leftWidth : undefined}
          />
        )}
        {showLeft && !isOverlayTier && (
          <div
            className={`pane-resizer ${draggingKey === 'leftWidth' ? 'dragging' : ''}`}
            role="separator"
            aria-orientation="vertical"
            aria-label="调整左侧边栏宽度"
            title="拖拽调整左侧边栏宽度 · 双击恢复默认"
            onPointerDown={startLeftResize}
            onDoubleClick={() => resetPanel('leftWidth')}
          />
        )}

        <main className="center-stage">
          {activeProposal && (
            <div className="diff-banner">
              <span>
                <strong>AI 补丁对比中：</strong> {activeProposal.explanation}（绿=新增 · 琥珀=改高/时值 · 红虚线=移除）
              </span>
              <div style={{ display: 'flex', gap: 5 }}>
                <button className="btn btn-sm btn-ghost-border" onClick={() => auditionDiff('A', activeProposal.originalAst, activeProposal.previewAst)}>
                  <Play size={11} /> 原版 A
                </button>
                <button className="btn btn-sm btn-ghost-border" onClick={() => auditionDiff('B', activeProposal.originalAst, activeProposal.previewAst)}>
                  <Play size={11} /> AI 版 B
                </button>
                <button className="btn btn-sm btn-success" onClick={() => void acceptProposal(activeProposal.id)}>
                  <Check size={11} /> 接受
                </button>
                <button className="btn btn-sm btn-danger" onClick={() => void rejectProposal(activeProposal.id)}>
                  <X size={11} /> 拒绝
                </button>
              </div>
            </div>
          )}

          <FindReplaceBar />
          <div className="editor-split" ref={editorSplitRef}>
            <OctaveGridEditor
              touchSelectMode={touchSelectMode}
              onChangeTouchSelectMode={setTouchSelectMode}
            />
            {showRawSplit && (
              <RawSplitPane
                widthRatio={panelSizes.rawRatio}
                resizing={draggingKey === 'rawRatio'}
                onResizeStart={(e) => {
                  const cw = editorSplitRef.current?.clientWidth || viewport.width;
                  startRawResize(cw)(e);
                }}
                onResizeReset={() => resetPanel('rawRatio')}
              />
            )}
          </div>
          <VirtualPianoBar />

          {(shouldShowVirtualKeypad(
            viewport.layoutTier,
            viewport.isCoarsePointer,
            isDesktopApp,
            viewport.keyboardInset,
            showRawSplit,
          ) || (!isDesktopApp && isOverlayTier && !showRawSplit && lyricEditSession !== null)) && (
            <MobileNotationKeypad
              touchSelectMode={touchSelectMode}
              onChangeTouchSelectMode={setTouchSelectMode}
              collapsed={keypadCollapsed}
              onToggleCollapsed={() => setKeypadCollapsed((v) => !v)}
              compact={viewport.orientation === 'landscape' && viewport.height <= 500}
              lyricMode={lyricEditSession !== null}
            />
          )}

          <BottomDrawer
            height={!isPhone ? (bottomTab === 'jianpu' || bottomTab === 'staff' ? panelSizes.jianpuHeight : panelSizes.bottomHeight) : undefined}
            resizing={draggingKey === 'bottomHeight' || draggingKey === 'jianpuHeight'}
            onResizeStart={!isPhone && bottomTab ? startBottomResize(bottomTab === 'jianpu' || bottomTab === 'staff') : undefined}
            onResizeReset={!isPhone && bottomTab ? () => resetPanel(bottomTab === 'jianpu' || bottomTab === 'staff' ? 'jianpuHeight' : 'bottomHeight') : undefined}
          />
        </main>

        {rightTab === 'ai' && !isOverlayTier && (
          <div
            className={`pane-resizer ${draggingKey === 'rightWidth' ? 'dragging' : ''}`}
            role="separator"
            aria-orientation="vertical"
            aria-label="调整右侧 AI 面板宽度"
            title="拖拽调整 AI 面板宽度 · 双击恢复默认"
            onPointerDown={startRightResize}
            onDoubleClick={() => resetPanel('rightWidth')}
          />
        )}
        <AiDrawer width={!isOverlayTier ? panelSizes.rightWidth : undefined} />
      </div>

      {/* Bottom Statusbar */}
      <footer className="statusbar">
        <div className="topbar-group" style={{ gap: 10, minWidth: 0, overflow: 'hidden' }}>
          <span className={`mode-pill ${editMode === 'aux-ins' ? 'aux' : 'edit'}`} style={{ flexShrink: 0 }}>
            {editMode === 'aux-ins' ? 'AUX-INS' : 'EDIT'}
          </span>
          <span className="status-item" style={{ flexShrink: 0 }}>
            L{caret.line} : C{caret.col} · M{mb.measure}.{mb.beat}.{mb.sub}
          </span>
          {ast && (
            <span
              className="status-item"
              data-testid="statusbar-tempo"
              onClick={() => useStudioStore.getState().openArrangingTools('tempo')}
              style={{
                flexShrink: 0,
                fontWeight: 600,
                cursor: 'pointer',
                color: curTempoInfo.rampState !== 'steady' ? 'var(--mode-aux)' : 'var(--accent)',
              }}
              title={`点击打开拍号/曲速识别与手动敲击测速 · 当前光标处实时速度（${curTempoInfo.label}，基准四分音符 ${curTempoInfo.quarterBpm.toFixed(1)} BPM${tempoScale !== 1 ? ` · 试听倍率 ${tempoScale.toFixed(2)}x` : ''}）`}
            >
              {curTempoInfo.label}
              {tempoScale !== 1 ? ` ×${tempoScale.toFixed(2)}` : ''}
            </span>
          )}
          {ast && (
            <span
              className="status-item"
              data-testid="statusbar-key"
              style={{ flexShrink: 0, color: 'var(--text-secondary)', fontWeight: 600 }}
              title={`当前光标处活动调号：${curKeyInfo.display}（记谱指令 ${curKeyInfo.tympDirective}）`}
            >
              {curKeyInfo.display}
            </span>
          )}
          {selections.length > 0 && (() => {
            const st = selectionStats(selections);
            return (
              <span
                className="status-item"
                style={{
                  color: 'var(--accent)',
                  fontWeight: 600,
                  flexShrink: 0,
                }}
                title="按 Esc 清空选区；支持 Delete/Backspace/Ctrl+C/X/Alt+↑↓/AUX-INS 批量操作"
              >
                已选 {st.lines > 1 ? `${st.lines} 行 · ` : ''}{st.spans} 处 · {st.cols} 列
              </span>
            );
          })()}
          {curNote && (
            <span className="status-item" style={{ color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {curNote.step}
              {curNote.alter >= 2 ? '𝄪' : curNote.alter === 1 ? '♯' : curNote.alter === -1 ? '♭' : curNote.alter <= -2 ? '𝄫' : ''}
              {curNote.octave} (MIDI {curNote.midi}
              {curNote.lyric ? ` · 「${curNote.lyric}」` : ''})
            </span>
          )}
          {editMode === 'aux-ins' ? (
            <span className="status-hint-wide" style={{ color: 'var(--mode-aux)' }}>
              键入 . &apos; * + - ~ 改机动行 | &quot; / L / 中文 填单音歌词 | Backspace 弹出 | F5 / Alt+Space 播放
            </span>
          ) : (
            <span className="status-hint-wide" style={{ color: 'var(--text-muted)' }}>
              Space {describeKey(keys, 'space')} | Shift+Space {describeKey(keys, 'shiftSpace')} | F5 / Alt+Space 播放 | Tab 1拍 | Shift+Tab 拍组 | 单击歌词逐字编辑
            </span>
          )}
        </div>
        <div className="topbar-group" style={{ gap: 10, flexShrink: 0 }}>
          {parseError && (
            <span style={{ color: 'var(--danger)', maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis' }} title={parseError}>
              解析错误: {parseError}
            </span>
          )}
          <button
            className="btn btn-sm"
            style={{ height: 20, padding: '0 6px', fontSize: 11, color: diagCount > 0 ? 'var(--warn)' : 'var(--success)', flexShrink: 0 }}
            onClick={() => setBottomTab('problems')}
          >
            {diagCount > 0 ? `⚠ ${diagCount} 诊断` : '✓ 0 诊断'}
          </button>
          {ast && (
            <span className="status-item status-desktop-only" title="C 核心增量解析耗时">
              AST {(ast.parseMs ?? 0).toFixed(1)} ms · {realVoiceCount} 实轨{emptyVoiceCount > 0 ? ` + ${emptyVoiceCount} 空槽` : ''}
            </span>
          )}
          <span className="status-item status-desktop-only">UTF-8 · .tymp</span>
        </div>
      </footer>

      <StudioModals onPickImport={() => void handlePickImport()} />

      {pendingSvpImport && (
        <Suspense fallback={null}>
          <LazySvpImportModal
            inspect={pendingSvpImport.inspect}
            busy={svpImporting}
            onCancel={() => {
              if (!svpImporting) setPendingSvpImport(null);
            }}
            onConfirm={(opts) => void handleConfirmSvpImport(opts)}
          />
        </Suspense>
      )}

      {toast && (
        <div
          className="toast-banner"
          style={{
            borderColor:
              toast.kind === 'danger'
                ? 'var(--danger)'
                : toast.kind === 'warn'
                ? 'var(--warn)'
                : toast.kind === 'success'
                ? 'var(--success)'
                : 'var(--border-strong)',
          }}
        >
          {toast.text}
        </div>
      )}
    </div>
  );
};

export const App: React.FC = () => (
  <ErrorBoundary>
    <StudioInner />
  </ErrorBoundary>
);
