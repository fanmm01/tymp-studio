/**
 * Unified StudioBackend router preserving 100% backward-compatible `api` exports
 * while adding first-class 3-mode switching (`hybrid` / `remote` / `offline`).
 */
import { isCapacitorNative } from '../platform/mobileBridge';
import { localWorkspace } from '../storage/opfsStore';
import type { ApiError, EventHandlers, StudioBackend, SyncConflictInfo, SyncSummary } from './backend';
import { HybridSyncBackend } from './hybridSyncBackend';
import { LocalWasmBackend } from './localWasmBackend';
import {
  isWailsDesktopEnv,
  RemoteDirectBackend,
  resolveDesktopConfig,
  type DesktopConfig,
} from './remoteDirectBackend';
import {
  deleteProfileToken,
  getProfileToken,
  loadEngineSettings,
  normalizeServerUrl,
  saveEngineSettings,
  saveProfileToken,
  type EngineMode,
  type EngineSettings,
  type ServerProfile,
} from './serverProfiles';
import type { FileReadResult } from './types';

export type { ApiError, EngineMode, EngineSettings, ServerProfile, StudioBackend, SyncConflictInfo, SyncSummary };

declare global {
  interface Window {
    runtime?: {
      EventsOn: (eventName: string, cb: (data: unknown) => void) => () => void;
    };
    go?: {
      main?: {
        DesktopApp?: {
          GetLocalBaseURL: () => Promise<string>;
          GetLocalConfig: () => Promise<DesktopConfig>;
          PickImportFile: () => Promise<string>;
          PickAndImportFile: (parts: string) => Promise<{ file: FileReadResult; log: string } | null>;
          PickWorkspaceDir: () => Promise<string>;
          SaveExportDialog: (defName: string) => Promise<string>;
          SaveExportFile: (defName: string, reqJSON: string, content: string) => Promise<string>;
        };
      };
    };
  }
}

export function isWailsDesktop(): boolean {
  return isWailsDesktopEnv();
}

export function resolveApiConfig(): Promise<DesktopConfig> {
  return resolveDesktopConfig();
}

let settings: EngineSettings = loadEngineSettings();
const listeners = new Set<() => void>();
let pendingSyncCount = 0;

function notifyEngineChange() {
  void localWorkspace
    .getOutbox()
    .then((b) => {
      pendingSyncCount = b.length;
      listeners.forEach((fn) => fn());
    })
    .catch(() => {
      listeners.forEach((fn) => fn());
    });
}

const localBackend = new LocalWasmBackend();
const remoteBackend = new RemoteDirectBackend(
  async () => {
    if (isWailsDesktopEnv()) {
      return { baseUrl: '', bearerToken: '', useWasmAccel: false };
    }
    const prof = settings.profiles.find((p) => p.id === settings.activeServerId) ?? null;
    const token = prof ? await getProfileToken(prof.id) : '';
    return {
      baseUrl: prof?.url ? normalizeServerUrl(prof.url) : '',
      bearerToken: token,
      useWasmAccel: Boolean(prof?.useWasmAccel ?? settings.useWasmAccelInRemote),
    };
  },
  async (issuedToken) => {
    if (settings.activeServerId) {
      await saveProfileToken(settings.activeServerId, issuedToken);
    }
  }
);
const hybridBackend = new HybridSyncBackend(localBackend, remoteBackend, notifyEngineChange);

function activeBackend(): StudioBackend {
  if (isWailsDesktopEnv()) return remoteBackend;
  if (settings.mode === 'offline') return localBackend;
  if (settings.mode === 'hybrid') {
    // Require a paired remote server when running inside Capacitor native WebView
    if (isCapacitorNative() && !settings.activeServerId) return localBackend;
    return hybridBackend;
  }
  if (isCapacitorNative() && !settings.activeServerId) return localBackend;
  return remoteBackend;
}

export const engineController = {
  getMode(): EngineMode {
    if (isWailsDesktopEnv()) return 'remote';
    return settings.mode;
  },
  getSettings(): EngineSettings {
    return { ...settings, profiles: settings.profiles.map((p) => ({ ...p })) };
  },
  getPendingSyncCount(): number {
    return pendingSyncCount;
  },
  getConflicts(): SyncConflictInfo[] {
    return hybridBackend.getConflicts();
  },
  getActiveProfile(): ServerProfile | null {
    return settings.profiles.find((p) => p.id === settings.activeServerId) ?? null;
  },
  onChange(cb: () => void): () => void {
    listeners.add(cb);
    return () => listeners.delete(cb);
  },
  setMode(mode: EngineMode): void {
    settings = { ...settings, mode };
    saveEngineSettings(settings);
    notifyEngineChange();
  },
  setUseWasmAccelInRemote(v: boolean): void {
    settings = { ...settings, useWasmAccelInRemote: v };
    saveEngineSettings(settings);
    notifyEngineChange();
  },
  setActiveServer(profileId: string | null): void {
    settings = { ...settings, activeServerId: profileId };
    saveEngineSettings(settings);
    notifyEngineChange();
  },
  async upsertProfile(profile: ServerProfile, token?: string): Promise<ServerProfile> {
    const clean: ServerProfile = {
      ...profile,
      url: normalizeServerUrl(profile.url),
    };
    const exists = settings.profiles.some((p) => p.id === clean.id);
    const profiles = exists
      ? settings.profiles.map((p) => (p.id === clean.id ? clean : p))
      : [...settings.profiles, clean];
    settings = { ...settings, profiles, activeServerId: clean.id };
    saveEngineSettings(settings);
    if (token !== undefined) {
      await saveProfileToken(clean.id, token);
    }
    notifyEngineChange();
    return clean;
  },
  async removeProfile(profileId: string): Promise<void> {
    await deleteProfileToken(profileId);
    const profiles = settings.profiles.filter((p) => p.id !== profileId);
    const activeServerId = settings.activeServerId === profileId ? (profiles[0]?.id ?? null) : settings.activeServerId;
    const mode = isCapacitorNative() && !activeServerId ? 'offline' : settings.mode;
    settings = { ...settings, profiles, activeServerId, mode };
    saveEngineSettings(settings);
    notifyEngineChange();
  },
  async syncNow(): Promise<SyncSummary> {
    return hybridBackend.syncNow();
  },
  async flushOutbox() {
    return hybridBackend.flushOutbox();
  },
  async resolveConflict(path: string, choice: 'keep-local' | 'use-remote' | 'save-copy') {
    return hybridBackend.resolveConflict(path, choice);
  },
  async refreshPendingCount(): Promise<number> {
    pendingSyncCount = await hybridBackend.getPendingCount();
    listeners.forEach((fn) => fn());
    return pendingSyncCount;
  },
};

export const api = {
  soundFontRequest: () => activeBackend().soundFontRequest(),
  authStatus: () => activeBackend().authStatus(),
  login: (secret: string) => activeBackend().login(secret),
  logout: () => activeBackend().logout(),
  systemInfo: () => activeBackend().systemInfo(),
  instruments: () => activeBackend().instruments(),

  listFiles: (dir = '') => activeBackend().listFiles(dir),
  openFile: (path: string) => activeBackend().openFile(path),
  saveFile: (
    path: string,
    content: string,
    reason = 'save',
    opts?: { expectedSha256?: string; workspaceRoot?: string; force?: boolean }
  ) => activeBackend().saveFile(path, content, reason, opts),
  deleteFile: (path: string) => activeBackend().deleteFile(path),
  createScore: (path: string, spec: Record<string, unknown>) => activeBackend().createScore(path, spec),
  saveMeta: (
    path: string,
    meta: Parameters<StudioBackend['saveMeta']>[1],
    opts?: { workspaceRoot?: string; keepalive?: boolean }
  ) => activeBackend().saveMeta(path, meta, opts),
  listSnapshots: (path: string) => activeBackend().listSnapshots(path),
  restoreSnapshot: (path: string, snapId: string) => activeBackend().restoreSnapshot(path, snapId),

  parseAST: (content: string, noLyrics = false) => activeBackend().parseAST(content, noLyrics),
  runTool: (content: string, subcmd: string, args: string[] = []) => activeBackend().runTool(content, subcmd, args),
  renderJianpu: (
    content: string,
    options: { workIdx?: number; voiceIndices?: number[]; measuresPerRow?: number; showChords?: boolean; showLyrics?: boolean }
  ) => activeBackend().renderJianpu(content, options),

  exportToWorkspace: (srcPath: string, content: string, request: Record<string, unknown>) =>
    activeBackend().exportToWorkspace(srcPath, content, request),
  exportDownload: (srcPath: string, content: string, request: Record<string, unknown>, fallbackName: string) =>
    activeBackend().exportDownload(srcPath, content, request, fallbackName),

  /** Native OS dialog import in Wails desktop mode. */
  pickAndImportDesktop: async (parts = ''): Promise<{ file: FileReadResult; log: string } | null> => {
    const da = window.go?.main?.DesktopApp;
    if (!da?.PickAndImportFile) return null;
    return da.PickAndImportFile(parts);
  },

  /** Native OS folder picker in Wails desktop mode. */
  pickWorkspaceDirDesktop: async (): Promise<string> => {
    const da = window.go?.main?.DesktopApp;
    if (!da?.PickWorkspaceDir) return '';
    return da.PickWorkspaceDir();
  },

  importUpload: (file: File, targetPath = '', parts = '') => activeBackend().importUpload(file, targetPath, parts),

  sv2Instances: () => activeBackend().sv2Instances(),
  sv2Prepare: (body: Parameters<StudioBackend['sv2Prepare']>[0]) => activeBackend().sv2Prepare(body),
  sv2Confirm: (confirmToken: string) => activeBackend().sv2Confirm(confirmToken),

  aiStatus: () => activeBackend().aiStatus(),
  aiModels: (refresh = false) => activeBackend().aiModels(refresh),
  aiElevate: (secret: string, ttlMinutes = 60) => activeBackend().aiElevate(secret, ttlMinutes),
  aiChat: (req: Parameters<StudioBackend['aiChat']>[0]) => activeBackend().aiChat(req),
  aiKill: (turnId: string) => activeBackend().aiKill(turnId),
  aiAcceptProposal: (id: string) => activeBackend().aiAcceptProposal(id),
  aiRejectProposal: (id: string) => activeBackend().aiRejectProposal(id),
  aiRollbackTurn: (turnId: string) => activeBackend().aiRollbackTurn(turnId),
};

export function subscribeEvents(handlers: EventHandlers): () => void {
  return activeBackend().subscribeEvents(handlers);
}
