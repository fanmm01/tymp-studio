/**
 * Unified StudioBackend router preserving 100% backward-compatible `api` exports
 * while adding first-class 3-mode switching (`hybrid` / `remote` / `offline`).
 */
import {
  addNativeSvsProgressListener,
  convertCapacitorFileSrc,
  getNativeAndroidSvsPlugin,
  hasNativeAndroidSvs,
  isCapacitorNative,
} from '../platform/mobileBridge';
import { webSvsEngine } from '../svs/webSvsEngine';
import { buildSyncScopeKey, DEFAULT_SYNC_SCOPE, localWorkspace } from '../storage/opfsStore';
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
import type {
  AiArtifactContent,
  AiModelsResponse,
  DesktopCloudAiStatus,
  DesktopCloudManifest,
  DesktopCloudPingResult,
  DesktopCloudSingleResult,
  DesktopCloudStatus,
  DesktopCloudSummary,
  ExternalFileEntry,
  FileReadResult,
  PatchProposal,
  SvsInstallProgress,
  SvsPhraseNote,
  SvsStatus,
  SvsVoicebankInfo,
  TurnRecord,
} from './types';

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
          ImportLocalFilePath?: (absPath: string, parts: string) => Promise<{ file: FileReadResult; log: string } | null>;
          InspectSvpLocal?: (absPath: string) => Promise<import('../import/svpToTymp').SvpInspectResult>;
          ImportSvpLocal?: (absPath: string, optsJSON: string) => Promise<{ file: FileReadResult; log: string }>;
          PickWorkspaceDir: () => Promise<string>;
          PickOpenExternalTymp?: () => Promise<FileReadResult | null>;
          PickSaveAsExternalTymp?: (defaultName: string, content: string, metaJSON?: string) => Promise<FileReadResult | null>;
          GetInitialExternalFile?: () => Promise<FileReadResult | null>;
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
const sessionExpiredListeners = new Set<(info: { reason: string; profileId?: string }) => void>();
const ephemeralTokens = new Map<string, string>();
let pendingSyncCount = 0;
let connectionGeneration = 0;
let handlingUnauthorized = false;

async function readEffectiveToken(profileId: string | null): Promise<string> {
  if (!profileId) return '';
  const mem = ephemeralTokens.get(profileId);
  if (mem !== undefined) return mem;
  return getProfileToken(profileId);
}

async function storeProfileToken(profileId: string, token: string, persist: boolean): Promise<void> {
  if (!token) {
    ephemeralTokens.delete(profileId);
    await deleteProfileToken(profileId);
    return;
  }
  if (!persist) {
    ephemeralTokens.set(profileId, token);
    // Clear any previously saved persistent token so closing the app forgets the session.
    await deleteProfileToken(profileId);
    return;
  }
  ephemeralTokens.delete(profileId);
  await saveProfileToken(profileId, token);
}

function computeActiveScopeKey(): string {
  if (isWailsDesktopEnv() || settings.mode === 'offline') return DEFAULT_SYNC_SCOPE;
  const prof = settings.profiles.find((p) => p.id === settings.activeServerId) ?? null;
  if (isCapacitorNative() && !prof) return DEFAULT_SYNC_SCOPE;
  return buildSyncScopeKey(
    prof?.id,
    prof?.url ? normalizeServerUrl(prof.url) : '',
    prof?.workspaceRoot,
    prof?.username
  );
}

function syncWorkspaceScope(): string {
  const scope = computeActiveScopeKey();
  localWorkspace.setActiveScope(scope);
  return scope;
}

syncWorkspaceScope();

function notifyEngineChange() {
  const scope = syncWorkspaceScope();
  void localWorkspace
    .getPendingCount(scope)
    .then((cnt) => {
      pendingSyncCount = cnt;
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
      return { profileId: 'desktop', baseUrl: '', bearerToken: '', useWasmAccel: false };
    }
    const prof = settings.profiles.find((p) => p.id === settings.activeServerId) ?? null;
    const token = prof ? await readEffectiveToken(prof.id) : '';
    return {
      profileId: prof?.id ?? 'same-origin',
      baseUrl: prof?.url ? normalizeServerUrl(prof.url) : '',
      bearerToken: token,
      useWasmAccel: Boolean(prof?.useWasmAccel ?? settings.useWasmAccelInRemote),
      workspaceRoot: prof?.workspaceRoot,
      username: prof?.username,
    };
  },
  async (issuedToken, meta) => {
    if (settings.activeServerId) {
      await storeProfileToken(settings.activeServerId, issuedToken, meta?.rememberMe !== false);
      const cur = settings.profiles.find((p) => p.id === settings.activeServerId);
      if (cur) {
        const nextKind = meta?.authKind ?? (cur.authKind === 'account' ? 'account' : 'bearer');
        const nextUser = meta?.username !== undefined ? meta.username || undefined : cur.username;
        const nextAi = meta?.aiAccess !== undefined ? meta.aiAccess : cur.aiAccess;
        settings = {
          ...settings,
          profiles: settings.profiles.map((p) =>
            p.id === cur.id ? { ...p, authKind: nextKind, username: nextUser, aiAccess: nextAi } : p
          ),
        };
        saveEngineSettings(settings);
      }
      connectionGeneration += 1;
      notifyEngineChange();
    }
  },
  (unauthEv) => {
    if (isWailsDesktopEnv() || handlingUnauthorized) return;
    const activeId = settings.activeServerId ?? 'same-origin';
    if (unauthEv.profileId && unauthEv.profileId !== activeId) {
      // Stale 401 from an old server profile after switching nodes: never log out the new node!
      return;
    }
    handlingUnauthorized = true;
    void (async () => {
      try {
        if (settings.activeServerId && unauthEv.bearerToken) {
          const curTok = await readEffectiveToken(settings.activeServerId);
          if (curTok && curTok !== unauthEv.bearerToken) {
            // User already re-authenticated with a fresh token; ignore delayed 401 from old token.
            return;
          }
        }
        await engineController.clearActiveSessionToken();
        sessionExpiredListeners.forEach((fn) =>
          fn({ reason: '登录会话已过期或失效，已自动退出，请重新登录', profileId: unauthEv.profileId })
        );
      } finally {
        handlingUnauthorized = false;
      }
    })();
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
    return hybridBackend.getConflicts(computeActiveScopeKey());
  },
  getActiveScopeKey(): string {
    return computeActiveScopeKey();
  },
  /** Changes whenever mode, active server identity, URL, workspace, or auth token changes (rebuilds WS). */
  getSubscriptionKey(): string {
    if (isWailsDesktopEnv()) return 'desktop';
    const prof = settings.profiles.find((p) => p.id === settings.activeServerId) ?? null;
    return `${settings.mode}|${prof?.id ?? 'same-origin'}|${prof?.url ?? ''}|${prof?.username ?? ''}|${prof?.workspaceRoot ?? ''}|${connectionGeneration}`;
  },
  getActiveProfile(): ServerProfile | null {
    return settings.profiles.find((p) => p.id === settings.activeServerId) ?? null;
  },
  onChange(cb: () => void): () => void {
    listeners.add(cb);
    return () => listeners.delete(cb);
  },
  onSessionExpired(cb: (info: { reason: string; profileId?: string }) => void): () => void {
    sessionExpiredListeners.add(cb);
    return () => sessionExpiredListeners.delete(cb);
  },
  setMode(mode: EngineMode): void {
    settings = { ...settings, mode };
    connectionGeneration += 1;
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
    connectionGeneration += 1;
    saveEngineSettings(settings);
    notifyEngineChange();
  },
  getEffectiveToken(profileId: string | null): Promise<string> {
    return readEffectiveToken(profileId);
  },
  async upsertProfile(
    profile: ServerProfile,
    token?: string,
    opts?: { activate?: boolean; persistToken?: boolean }
  ): Promise<ServerProfile> {
    const clean: ServerProfile = {
      ...profile,
      url: normalizeServerUrl(profile.url),
    };
    const exists = settings.profiles.some((p) => p.id === clean.id);
    const profiles = exists
      ? settings.profiles.map((p) => (p.id === clean.id ? clean : p))
      : [...settings.profiles, clean];
    const shouldActivate = opts?.activate === true;
    const prevProf = settings.profiles.find((p) => p.id === clean.id);
    const connChanged =
      (shouldActivate && settings.activeServerId !== clean.id) ||
      (prevProf && (prevProf.url !== clean.url || prevProf.workspaceRoot !== clean.workspaceRoot)) ||
      token !== undefined;
    settings = {
      ...settings,
      profiles,
      activeServerId: shouldActivate ? clean.id : settings.activeServerId,
    };
    if (connChanged) connectionGeneration += 1;
    saveEngineSettings(settings);
    if (token !== undefined) {
      await storeProfileToken(clean.id, token, opts?.persistToken !== false);
    }
    notifyEngineChange();
    return clean;
  },
  async removeProfile(profileId: string): Promise<void> {
    ephemeralTokens.delete(profileId);
    await deleteProfileToken(profileId);
    const profiles = settings.profiles.filter((p) => p.id !== profileId);
    const activeServerId = settings.activeServerId === profileId ? (profiles[0]?.id ?? null) : settings.activeServerId;
    const mode = isCapacitorNative() && !activeServerId ? 'offline' : settings.mode;
    settings = { ...settings, profiles, activeServerId, mode };
    connectionGeneration += 1;
    saveEngineSettings(settings);
    notifyEngineChange();
  },
  syncAuthProfileMeta(meta: { authEnabled?: boolean; authenticated?: boolean; username?: string; role?: string; aiAccess?: boolean }): void {
    if (isWailsDesktopEnv() || !settings.activeServerId) return;
    const cur = settings.profiles.find((p) => p.id === settings.activeServerId);
    if (!cur) return;
    if (meta.authEnabled && !meta.authenticated) {
      // Server explicitly rejected current credentials -> wipe stale profile identity & expired token!
      if (cur.authKind !== 'none' || cur.username || cur.aiAccess) {
        void engineController.clearActiveSessionToken();
      } else {
        void readEffectiveToken(cur.id).then((tok) => {
          if (tok) void engineController.clearActiveSessionToken();
        });
      }
      return;
    }
    if (!meta.authenticated) return;
    const nextUser = meta.username ? meta.username : cur.username;
    const nextAi = typeof meta.aiAccess === 'boolean' ? meta.aiAccess : cur.aiAccess;
    const nextKind: ServerProfile['authKind'] =
      meta.role === 'user' ? 'account' : cur.authKind;
    if (cur.username === nextUser && cur.aiAccess === nextAi && cur.authKind === nextKind) return;
    settings = {
      ...settings,
      profiles: settings.profiles.map((p) =>
        p.id === cur.id ? { ...p, username: nextUser, aiAccess: nextAi, authKind: nextKind } : p
      ),
    };
    saveEngineSettings(settings);
    notifyEngineChange();
  },
  async clearActiveSessionToken(): Promise<void> {
    if (isWailsDesktopEnv() || !settings.activeServerId) return;
    const id = settings.activeServerId;
    ephemeralTokens.delete(id);
    await deleteProfileToken(id);
    settings = {
      ...settings,
      profiles: settings.profiles.map((p) =>
        p.id === id ? { ...p, authKind: 'none', username: undefined, aiAccess: undefined } : p
      ),
    };
    connectionGeneration += 1;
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
    pendingSyncCount = await hybridBackend.getPendingCount(computeActiveScopeKey());
    listeners.forEach((fn) => fn());
    return pendingSyncCount;
  },
};

export const api = {
  soundFontRequest: () => activeBackend().soundFontRequest(),
  authStatus: async () => {
    const res = await activeBackend().authStatus();
    engineController.syncAuthProfileMeta(res);
    return res;
  },
  login: (secret: string, rememberMe?: boolean) => activeBackend().login(secret, rememberMe),
  loginAccount: (username: string, password: string, rememberMe?: boolean) =>
    activeBackend().loginAccount(username, password, rememberMe),
  registerAccount: (username: string, password: string, inviteCode = '', rememberMe?: boolean) =>
    activeBackend().registerAccount(username, password, inviteCode, rememberMe),
  redeemInviteCode: async (inviteCode: string) => {
    const res = await activeBackend().redeemInviteCode(inviteCode);
    if (res.ok && res.aiAccess) {
      engineController.syncAuthProfileMeta({ authenticated: true, username: res.username, aiAccess: true });
    }
    return res;
  },
  logout: async () => {
    const res = await activeBackend().logout().catch(() => ({ ok: true }));
    await engineController.clearActiveSessionToken();
    return res;
  },
  systemInfo: (refresh = false) => activeBackend().systemInfo(refresh),
  instruments: () => activeBackend().instruments(),

  listFiles: (dir = '') => activeBackend().listFiles(dir),
  openFile: (path: string) => activeBackend().openFile(path),
  saveFile: (
    path: string,
    content: string,
    reason = 'save',
    opts?: { expectedSha256?: string; workspaceRoot?: string; force?: boolean; createOnly?: boolean }
  ) => activeBackend().saveFile(path, content, reason, opts),
  deleteFile: (path: string, opts?: { expectedSha256?: string; workspaceRoot?: string }) =>
    activeBackend().deleteFile(path, opts),
  createScore: (path: string, spec: Record<string, unknown>) => activeBackend().createScore(path, spec),
  saveMeta: (
    path: string,
    meta: Parameters<StudioBackend['saveMeta']>[1],
    opts?: { workspaceRoot?: string; keepalive?: boolean }
  ) => activeBackend().saveMeta(path, meta, opts),
  listSnapshots: (path: string) => activeBackend().listSnapshots(path),
  readSnapshot: (path: string, snapId: string) => activeBackend().readSnapshot(path, snapId),
  restoreSnapshot: (path: string, snapId: string) => activeBackend().restoreSnapshot(path, snapId),

  parseAST: (content: string, noLyrics = false) => activeBackend().parseAST(content, noLyrics),
  runTool: (content: string, subcmd: string, args: string[] = []) => activeBackend().runTool(content, subcmd, args),
  renderJianpu: (
    content: string,
    options: { workIdx?: number; voiceIndices?: number[]; measuresPerRow?: number; showChords?: boolean; showLyrics?: boolean; showFretboards?: boolean }
  ) => activeBackend().renderJianpu(content, options),
  exportMusicXMLText: (content: string, workIdx = 0) => activeBackend().exportMusicXMLText(content, workIdx),

  exportToWorkspace: (srcPath: string, content: string, request: Record<string, unknown>) =>
    activeBackend().exportToWorkspace(srcPath, content, request),
  exportDownload: (srcPath: string, content: string, request: Record<string, unknown>, fallbackName: string) =>
    activeBackend().exportDownload(srcPath, content, request, fallbackName),

  /** Native OS dialog import in Wails desktop mode. */
  pickImportFileDesktop: async (): Promise<string> => {
    const da = window.go?.main?.DesktopApp;
    if (!da?.PickImportFile) return '';
    return da.PickImportFile();
  },

  importLocalFileDesktop: async (absPath: string, parts = ''): Promise<{ file: FileReadResult; log: string } | null> => {
    const da = window.go?.main?.DesktopApp;
    if (!da?.ImportLocalFilePath) return null;
    return da.ImportLocalFilePath(absPath, parts);
  },

  inspectSvpDesktop: async (absPath: string): Promise<import('../import/svpToTymp').SvpInspectResult> => {
    const da = window.go?.main?.DesktopApp;
    if (!da?.InspectSvpLocal) throw new Error('当前桌面宿主不支持 .svp 工程预检');
    return da.InspectSvpLocal(absPath);
  },

  importSvpDesktop: async (
    absPath: string,
    opts: import('../import/svpToTymp').SvpImportOptions
  ): Promise<{ file: FileReadResult; log: string }> => {
    const da = window.go?.main?.DesktopApp;
    if (!da?.ImportSvpLocal) throw new Error('当前桌面宿主不支持 .svp 导入');
    return da.ImportSvpLocal(absPath, JSON.stringify(opts ?? {}));
  },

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

  importUpload: (
    file: File,
    targetPath = '',
    parts = '',
    svpOptions?: import('../import/svpToTymp').SvpImportOptions
  ) => activeBackend().importUpload(file, targetPath, parts, svpOptions),

  sv2Instances: () => activeBackend().sv2Instances(),
  sv2SetBridgeDir: (dir: string) => activeBackend().sv2SetBridgeDir ? activeBackend().sv2SetBridgeDir!(dir) : Promise.reject(new Error('仅桌面端支持设置 SV2 桥梁目录')),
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
  aiGetArtifact: (id: string) => activeBackend().aiGetArtifact(id),
  aiOpenArtifactExternal: (id: string) => activeBackend().aiOpenArtifactExternal(id),
};

export function subscribeEvents(handlers: EventHandlers): () => void {
  return activeBackend().subscribeEvents(handlers);
}

async function cloudJSON<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await remoteBackend.rawFetch(path, { ...init, headers });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = { error: text };
    }
  }
  if (!res.ok) {
    const err = new Error(String(parsed.error || `HTTP ${res.status}`)) as ApiError & {
      statusPayload?: DesktopCloudStatus;
      resultPayload?: DesktopCloudSingleResult;
    };
    err.status = res.status;
    if (typeof parsed.code === 'string') err.code = parsed.code;
    if (parsed.status && typeof parsed.status === 'object') {
      err.statusPayload = parsed.status as DesktopCloudStatus;
      emitCloudStatus(err.statusPayload);
    }
    if (parsed.result && typeof parsed.result === 'object') {
      err.resultPayload = parsed.result as DesktopCloudSingleResult;
    }
    throw err;
  }
  return parsed as unknown as T;
}

const cloudListeners = new Set<(st: DesktopCloudStatus) => void>();
function emitCloudStatus(st: DesktopCloudStatus): DesktopCloudStatus {
  cloudListeners.forEach((fn) => fn(st));
  return st;
}

/** Desktop-only native Go cloud sync controller (calls local 127.0.0.1:0 loopback strictly). */
export const desktopCloud = {
  onChange(cb: (st: DesktopCloudStatus) => void): () => void {
    cloudListeners.add(cb);
    return () => cloudListeners.delete(cb);
  },
  emitStatus(st: DesktopCloudStatus): DesktopCloudStatus {
    return emitCloudStatus(st);
  },
  async status(): Promise<DesktopCloudStatus> {
    return emitCloudStatus(await cloudJSON<DesktopCloudStatus>('/api/v1/cloud/status'));
  },
  async verify(): Promise<DesktopCloudStatus> {
    return emitCloudStatus(await cloudJSON<DesktopCloudStatus>('/api/v1/cloud/verify', { method: 'POST' }));
  },
  async clearSavedPassword(): Promise<DesktopCloudStatus> {
    return emitCloudStatus(
      await cloudJSON<DesktopCloudStatus>('/api/v1/cloud/saved-credentials', { method: 'DELETE' })
    );
  },
  async updateConfig(patch: {
    enabled?: boolean;
    autoSyncOnSave?: boolean;
    serverUrl?: string;
  }): Promise<DesktopCloudStatus> {
    return emitCloudStatus(
      await cloudJSON<DesktopCloudStatus>('/api/v1/cloud/config', {
        method: 'PUT',
        body: JSON.stringify(patch),
      })
    );
  },
  ping(url?: string): Promise<DesktopCloudPingResult> {
    const q = url ? `?url=${encodeURIComponent(url)}` : '';
    return cloudJSON<DesktopCloudPingResult>(`/api/v1/cloud/ping${q}`);
  },
  async loginAccount(
    serverUrl: string,
    username: string,
    password: string,
    opts?: { rememberMe?: boolean; rememberPassword?: boolean; useSavedPassword?: boolean }
  ): Promise<DesktopCloudStatus> {
    return emitCloudStatus(
      await cloudJSON<DesktopCloudStatus>('/api/v1/cloud/login', {
        method: 'POST',
        body: JSON.stringify({
          serverUrl,
          username,
          password,
          rememberMe: opts?.rememberMe ?? true,
          rememberPassword: opts?.rememberPassword,
          useSavedPassword: opts?.useSavedPassword ?? false,
        }),
      })
    );
  },
  async registerAccount(
    serverUrl: string,
    username: string,
    password: string,
    inviteCode = '',
    opts?: { rememberMe?: boolean; rememberPassword?: boolean }
  ): Promise<DesktopCloudStatus> {
    return emitCloudStatus(
      await cloudJSON<DesktopCloudStatus>('/api/v1/cloud/register', {
        method: 'POST',
        body: JSON.stringify({
          serverUrl,
          username,
          password,
          inviteCode: inviteCode || undefined,
          rememberMe: opts?.rememberMe ?? true,
          rememberPassword: opts?.rememberPassword,
        }),
      })
    );
  },
  async loginSecret(
    serverUrl: string,
    secret: string,
    staticToken = false,
    opts?: { rememberMe?: boolean }
  ): Promise<DesktopCloudStatus> {
    return emitCloudStatus(
      await cloudJSON<DesktopCloudStatus>('/api/v1/cloud/login', {
        method: 'POST',
        body: JSON.stringify({
          serverUrl,
          secret,
          staticToken,
          rememberMe: opts?.rememberMe ?? true,
        }),
      })
    );
  },
  async redeemInvite(inviteCode: string): Promise<DesktopCloudStatus> {
    return emitCloudStatus(
      await cloudJSON<DesktopCloudStatus>('/api/v1/cloud/redeem-invite', {
        method: 'POST',
        body: JSON.stringify({ inviteCode }),
      })
    );
  },
  async logout(): Promise<DesktopCloudStatus> {
    return emitCloudStatus(await cloudJSON<DesktopCloudStatus>('/api/v1/cloud/logout', { method: 'POST' }));
  },
  remoteFiles(): Promise<DesktopCloudManifest> {
    return cloudJSON<DesktopCloudManifest>('/api/v1/cloud/remote-files');
  },
  async syncNow(): Promise<{ summary: DesktopCloudSummary; status: DesktopCloudStatus }> {
    const res = await cloudJSON<{ summary: DesktopCloudSummary; status: DesktopCloudStatus }>('/api/v1/cloud/sync', {
      method: 'POST',
    });
    emitCloudStatus(res.status);
    return res;
  },
  async syncFile(
    path: string,
    direction: 'push' | 'pull',
    force = false
  ): Promise<{ result: DesktopCloudSingleResult; status: DesktopCloudStatus }> {
    const res = await cloudJSON<{ result: DesktopCloudSingleResult; status: DesktopCloudStatus }>(
      '/api/v1/cloud/sync-file',
      {
        method: 'POST',
        body: JSON.stringify({ path, direction, force }),
      }
    );
    emitCloudStatus(res.status);
    return res;
  },
  async resolveConflict(
    path: string,
    choice: 'keep-local' | 'use-remote' | 'save-copy'
  ): Promise<DesktopCloudStatus> {
    return emitCloudStatus(
      await cloudJSON<DesktopCloudStatus>('/api/v1/cloud/resolve', {
        method: 'POST',
        body: JSON.stringify({ path, choice }),
      })
    );
  },
  aiStatus(refresh = false): Promise<DesktopCloudAiStatus> {
    const q = refresh ? '?refresh=1' : '';
    return cloudJSON<DesktopCloudAiStatus>(`/api/v1/cloud/ai/status${q}`);
  },
  aiModels(refresh = false): Promise<AiModelsResponse> {
    const q = refresh ? '?refresh=1' : '';
    return cloudJSON<AiModelsResponse>(`/api/v1/cloud/ai/models${q}`);
  },
  aiStream(active: boolean): Promise<{ ok: boolean; active: boolean }> {
    return cloudJSON<{ ok: boolean; active: boolean }>('/api/v1/cloud/ai/stream', {
      method: 'POST',
      body: JSON.stringify({ active }),
    });
  },
  aiChat(req: Parameters<StudioBackend['aiChat']>[0]): Promise<{ turnId: string }> {
    return cloudJSON<{ turnId: string }>('/api/v1/cloud/ai/chat', {
      method: 'POST',
      body: JSON.stringify(req),
    });
  },
  aiKill(turnId: string): Promise<{ killed: boolean }> {
    return cloudJSON<{ killed: boolean }>('/api/v1/cloud/ai/kill', {
      method: 'POST',
      body: JSON.stringify({ turnId }),
    });
  },
  aiElevate(secret: string, ttlMinutes = 60): Promise<{ ok: boolean; elevatedUntil: string }> {
    return cloudJSON<{ ok: boolean; elevatedUntil: string }>('/api/v1/cloud/ai/elevate', {
      method: 'POST',
      body: JSON.stringify({ secret, ttlMinutes }),
    });
  },
  aiAcceptProposal(
    id: string,
    opts?: { expectedLocalSha256?: string; filePath?: string }
  ): Promise<PatchProposal> {
    return cloudJSON<PatchProposal>(`/api/v1/cloud/ai/proposals/${encodeURIComponent(id)}/accept`, {
      method: 'POST',
      body: JSON.stringify(opts ?? {}),
    });
  },
  aiRejectProposal(id: string): Promise<PatchProposal> {
    return cloudJSON<PatchProposal>(`/api/v1/cloud/ai/proposals/${encodeURIComponent(id)}/reject`, {
      method: 'POST',
    });
  },
  aiRollbackTurn(turnId: string): Promise<TurnRecord> {
    return cloudJSON<TurnRecord>(`/api/v1/cloud/ai/turns/${encodeURIComponent(turnId)}/rollback`, {
      method: 'POST',
    });
  },
  aiGetArtifact(id: string): Promise<AiArtifactContent> {
    return cloudJSON<AiArtifactContent>(`/api/v1/cloud/ai/artifacts/${encodeURIComponent(id)}`);
  },
};

/** Desktop-only native window close-guard loopback helpers. */
export const desktopWindow = {
  async setDirtyState(dirty: boolean, filePath: string): Promise<void> {
    if (!isWailsDesktopEnv()) return;
    await cloudJSON<{ ok: boolean }>('/api/v1/desktop/dirty', {
      method: 'POST',
      body: JSON.stringify({ dirty, filePath }),
    });
  },
  async confirmClose(): Promise<void> {
    if (!isWailsDesktopEnv()) return;
    await cloudJSON<{ ok: boolean }>('/api/v1/desktop/confirm-close', {
      method: 'POST',
    });
  },
};

/** Desktop-only arbitrary `.tymp` in-place open/save-as helpers (never available on Web server). */
export const desktopExternal = {
  async listRecent(): Promise<ExternalFileEntry[]> {
    if (!isWailsDesktopEnv()) return [];
    try {
      const r = await cloudJSON<{ files?: ExternalFileEntry[] }>('/api/v1/external/recent');
      return Array.isArray(r.files) ? r.files : [];
    } catch {
      return [];
    }
  },
  async pickOpenTymp(): Promise<FileReadResult | null> {
    const fn = window.go?.main?.DesktopApp?.PickOpenExternalTymp;
    if (!fn) throw new Error('当前版本桌面宿主未提供外部 .tymp 打开能力');
    return fn();
  },
  async pickSaveAsTymp(defaultName: string, content: string, metaJSON = ''): Promise<FileReadResult | null> {
    const fn = window.go?.main?.DesktopApp?.PickSaveAsExternalTymp;
    if (!fn) throw new Error('当前版本桌面宿主未提供另存为 .tymp 能力');
    return fn(defaultName, content, metaJSON);
  },
  async getInitialExternalFile(): Promise<FileReadResult | null> {
    const fn = window.go?.main?.DesktopApp?.GetInitialExternalFile;
    if (!fn) return null;
    try {
      return await fn();
    } catch {
      return null;
    }
  },
};

/**
 * Open-source DiffSinger ONNX Singing Voice Synthesis API (v1.5.4 · 100% Client-Side).
 * Routes strictly to the local device engine across all modes (Offline / Hybrid / Remote):
 *   1. Android APK (Capacitor) -> Native `TympSvs` plugin (`onnxruntime-android` + `filesDir/svs/`)
 *   2. Desktop (Wails)         -> Local PC `127.0.0.1` Go `internal/svs`
 *   3. Web / PWA / iOS         -> Client browser OPFS + lazy `onnxruntime-web` Web Worker
 * Never sends voicebank deployment or synthesis requests to a remote `tymp-server`.
 */
export const svsApi = {
  deploymentScope(): 'android-native' | 'desktop-local' | 'web-opfs' {
    if (hasNativeAndroidSvs()) return 'android-native';
    if (isWailsDesktopEnv()) return 'desktop-local';
    return 'web-opfs';
  },
  canPickNativeZip(): boolean {
    return Boolean(getNativeAndroidSvsPlugin()?.pickAndImportZip);
  },
  onInstallProgress(cb: (prog: SvsInstallProgress) => void): () => void {
    if (hasNativeAndroidSvs()) return addNativeSvsProgressListener(cb);
    if (!isWailsDesktopEnv()) return webSvsEngine.onProgress(cb);
    return () => {};
  },
  async fetchDesktopLocalBase(): Promise<{ baseUrl: string; headers: Record<string, string> }> {
    const cfg = await resolveDesktopConfig();
    const headers: Record<string, string> = {};
    if (cfg.token) headers['X-Tymp-Desktop-Token'] = cfg.token;
    return { baseUrl: cfg.baseUrl, headers };
  },
  async status(refresh = false): Promise<SvsStatus> {
    const native = getNativeAndroidSvsPlugin();
    if (native) {
      return await native.getStatus();
    }
    if (isWailsDesktopEnv()) {
      const { baseUrl, headers } = await this.fetchDesktopLocalBase();
      const res = await fetch(`${baseUrl}/api/v1/svs/status${refresh ? '?refresh=1' : ''}`, {
        credentials: 'include',
        headers,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const st = (await res.json()) as SvsStatus;
      return { ...st, deploymentScope: 'desktop-local' };
    }
    return await webSvsEngine.status();
  },
  async installPreset(presetId: string): Promise<{ ok: boolean; started?: boolean }> {
    const native = getNativeAndroidSvsPlugin();
    if (native) {
      return await native.installPreset({ presetId });
    }
    if (isWailsDesktopEnv()) {
      const { baseUrl, headers } = await this.fetchDesktopLocalBase();
      const res = await fetch(`${baseUrl}/api/v1/svs/voicebanks/install`, {
        method: 'POST',
        credentials: 'include',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ presetId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
      return data as { ok: boolean; started?: boolean };
    }
    return await webSvsEngine.installPreset(presetId);
  },
  async installFromUrl(url: string, name = ''): Promise<{ ok: boolean; started?: boolean; voicebankId?: string }> {
    const native = getNativeAndroidSvsPlugin();
    if (native) {
      return await native.installFromUrl({ url, name });
    }
    if (isWailsDesktopEnv()) {
      const { baseUrl, headers } = await this.fetchDesktopLocalBase();
      const res = await fetch(`${baseUrl}/api/v1/svs/voicebanks/install`, {
        method: 'POST',
        credentials: 'include',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, name }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
      return data as { ok: boolean; started?: boolean; voicebankId?: string };
    }
    return await webSvsEngine.installFromUrl(url, name);
  },
  async cancelInstall(): Promise<{ cancelled: boolean }> {
    const native = getNativeAndroidSvsPlugin();
    if (native) {
      return await native.cancelInstall();
    }
    if (isWailsDesktopEnv()) {
      const { baseUrl, headers } = await this.fetchDesktopLocalBase();
      const res = await fetch(`${baseUrl}/api/v1/svs/voicebanks/cancel`, {
        method: 'POST',
        credentials: 'include',
        headers,
      });
      const data = await res.json().catch(() => ({}));
      return { cancelled: Boolean((data as { cancelled?: boolean }).cancelled) };
    }
    return await webSvsEngine.cancelInstall();
  },
  async pickAndImportNativeZip(): Promise<{ ok?: boolean; cancelled?: boolean; voicebank?: SvsVoicebankInfo }> {
    const native = getNativeAndroidSvsPlugin();
    if (!native?.pickAndImportZip) {
      throw new Error('当前环境不支持 Android 原生文件选择器导入');
    }
    return await native.pickAndImportZip();
  },
  async importZip(file: File): Promise<{ ok: boolean; voicebank: SvsVoicebankInfo }> {
    if (isWailsDesktopEnv()) {
      const { baseUrl, headers } = await this.fetchDesktopLocalBase();
      const fd = new FormData();
      fd.append('file', file);
      const res = await fetch(`${baseUrl}/api/v1/svs/voicebanks/install`, {
        method: 'POST',
        credentials: 'include',
        headers,
        body: fd,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
      return data as { ok: boolean; voicebank: SvsVoicebankInfo };
    }
    return await webSvsEngine.importZip(file);
  },
  async deleteVoicebank(id: string): Promise<void> {
    const native = getNativeAndroidSvsPlugin();
    if (native) {
      await native.deleteVoicebank({ id });
      return;
    }
    if (isWailsDesktopEnv()) {
      const { baseUrl, headers } = await this.fetchDesktopLocalBase();
      const res = await fetch(`${baseUrl}/api/v1/svs/voicebanks?id=${encodeURIComponent(id)}`, {
        method: 'DELETE',
        credentials: 'include',
        headers,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
      }
      return;
    }
    await webSvsEngine.deleteVoicebank(id);
  },
  async clearCache(): Promise<void> {
    const native = getNativeAndroidSvsPlugin();
    if (native) {
      await native.clearCache();
      return;
    }
    if (isWailsDesktopEnv()) {
      const { baseUrl, headers } = await this.fetchDesktopLocalBase();
      const res = await fetch(`${baseUrl}/api/v1/svs/cache/clear`, {
        method: 'POST',
        credentials: 'include',
        headers,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
      }
      return;
    }
    await webSvsEngine.clearCache();
  },
  async unloadEngine(): Promise<void> {
    const native = getNativeAndroidSvsPlugin();
    if (native) {
      await native.unloadEngine();
      return;
    }
    if (isWailsDesktopEnv()) {
      const { baseUrl, headers } = await this.fetchDesktopLocalBase();
      await fetch(`${baseUrl}/api/v1/svs/unload`, {
        method: 'POST',
        credentials: 'include',
        headers,
      });
      return;
    }
    await webSvsEngine.unloadEngine();
  },
  async renderPhrase(req: {
    voicebankId: string;
    lang?: string;
    notes: SvsPhraseNote[];
    expression?: import('./types').SvsExpressionParams;
  }): Promise<{ wav: ArrayBuffer; cacheHit: boolean; singer: string }> {
    const native = getNativeAndroidSvsPlugin();
    if (native) {
      const res = await native.renderPhrase(req);
      const url = convertCapacitorFileSrc(res.filePath);
      const wavRes = await fetch(url);
      if (!wavRes.ok) {
        throw new Error(`读取端侧合成 WAV 失败 (HTTP ${wavRes.status})`);
      }
      const wav = await wavRes.arrayBuffer();
      return { wav, cacheHit: Boolean(res.cacheHit), singer: res.singer || req.voicebankId };
    }
    if (isWailsDesktopEnv()) {
      const { baseUrl, headers } = await this.fetchDesktopLocalBase();
      const res = await fetch(`${baseUrl}/api/v1/svs/render-phrase`, {
        method: 'POST',
        credentials: 'include',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(req),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
      }
      const wav = await res.arrayBuffer();
      const rawSinger = res.headers.get('X-Tymp-SVS-Singer') || '';
      let decodedSinger = req.voicebankId;
      if (rawSinger) {
        try {
          decodedSinger = decodeURIComponent(rawSinger);
        } catch {
          decodedSinger = rawSinger;
        }
      }
      return {
        wav,
        cacheHit: res.headers.get('X-Tymp-SVS-Cache') === 'hit',
        singer: decodedSinger,
      };
    }
    return await webSvsEngine.renderPhrase(req);
  },
};

export const audioToolsApi = {
  /** Queries Desktop/Server ONNX AudioTools status (returns unavailable gracefully in pure offline mode). */
  async status(refresh = false): Promise<import('./types').AudioToolsStatus> {
    if (!isWailsDesktopEnv() && (settings.mode === 'offline' || (isCapacitorNative() && !settings.activeServerId))) {
      return {
        available: false,
        hasOnnxRuntime: false,
        hasNumpy: false,
        hasScipy: false,
        hasSoundfile: false,
        workerLoaded: false,
        models: [],
        runtimeHint: '当前处于纯离线模式，已启用内置纯前端 DSP 分轨与转谱引擎。',
      };
    }
    const res = await remoteBackend.rawFetch(`/api/v1/audiotools/status${refresh ? '?refresh=1' : ''}`, {
      method: 'GET',
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return res.json() as Promise<import('./types').AudioToolsStatus>;
  },

  async installPreset(presetId: string): Promise<void> {
    const res = await remoteBackend.rawFetch('/api/v1/audiotools/models/install', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ presetId }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
  },

  async installFromUrl(url: string, name?: string, category?: string): Promise<{ modelId: string }> {
    const res = await remoteBackend.rawFetch('/api/v1/audiotools/models/install', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, name, category }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
    return data as { modelId: string };
  },

  async importOnnxFile(file: File, category = 'vocal'): Promise<import('./types').AudioToolsModelInfo> {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('category', category);
    const res = await remoteBackend.rawFetch('/api/v1/audiotools/models/install', {
      method: 'POST',
      body: fd,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
    return (data as { model: import('./types').AudioToolsModelInfo }).model;
  },

  async cancelInstall(): Promise<void> {
    await remoteBackend.rawFetch('/api/v1/audiotools/models/cancel', { method: 'POST' });
  },

  async deleteModel(id: string): Promise<void> {
    const res = await remoteBackend.rawFetch(`/api/v1/audiotools/models?id=${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
    }
  },

  async separateOnnx(
    wavBytes: Uint8Array,
    mode: 'vocal' | 'karaoke' | 'vocal_harmony' | 'instrumental' | 'custom',
    modelId?: string,
    signal?: AbortSignal
  ): Promise<Uint8Array> {
    const qs = new URLSearchParams({ mode });
    if (modelId) qs.set('modelId', modelId);
    const bodyBuf =
      wavBytes.byteOffset === 0 && wavBytes.byteLength === wavBytes.buffer.byteLength
        ? (wavBytes.buffer as ArrayBuffer)
        : wavBytes.slice().buffer;
    const res = await remoteBackend.rawFetch(`/api/v1/audiotools/separate?${qs.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: bodyBuf,
      signal,
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error((data as { error?: string }).error || `ONNX 分轨失败 (HTTP ${res.status})`);
    }
    return new Uint8Array(await res.arrayBuffer());
  },

  async transcribeBasicPitch(
    wavBytes: Uint8Array,
    opts?: { onset?: number; frame?: number; minMs?: number; signal?: AbortSignal }
  ): Promise<{ notes: Array<{ startSec: number; endSec: number; midi: number; confidence: number }>; durationSec: number }> {
    const qs = new URLSearchParams();
    if (opts?.onset) qs.set('onset', String(opts.onset));
    if (opts?.frame) qs.set('frame', String(opts.frame));
    if (opts?.minMs) qs.set('minMs', String(opts.minMs));
    const bodyBuf =
      wavBytes.byteOffset === 0 && wavBytes.byteLength === wavBytes.buffer.byteLength
        ? (wavBytes.buffer as ArrayBuffer)
        : wavBytes.slice().buffer;
    const res = await remoteBackend.rawFetch(`/api/v1/audiotools/transcribe?${qs.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: bodyBuf,
      signal: opts?.signal,
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error((data as { error?: string }).error || `Basic Pitch 转谱失败 (HTTP ${res.status})`);
    }
    return res.json();
  },
};
