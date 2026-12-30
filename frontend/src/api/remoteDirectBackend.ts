/**
 * HTTP / WebSocket StudioBackend supporting:
 *   - Wails Desktop local loopback server (X-Tymp-Desktop-Token + window.runtime EventsOn)
 *   - Same-origin self-hosted `--serve` web session (HttpOnly Cookie)
 *   - Cross-origin Mobile PWA / Capacitor remote server (`Authorization: Bearer` + 30s one-time `ws-ticket`)
 *   - Optional local WASM AST acceleration (`useWasmAccel`) to avoid uploading 3 MB scores on every keystroke!
 */
import { exportNativeFile, isCapacitorNative } from '../platform/mobileBridge';
import { wasmCore } from '../workers/tympCoreClient';
import type { ApiError, EventHandlers, StudioBackend, SyncManifestEntry } from './backend';
import type {
  AiArtifactContent,
  AiStreamEvent,
  AstResponse,
  AuthSessionResult,
  AuthStatus,
  DesktopCloudStatus,
  FileReadResult,
  InstrumentCatalog,
  PatchProposal,
  PermissionMode,
  ProjectMeta,
  SnapshotInfo,
  Sv2Instance,
  Sv2InstancesResponse,
  Sv2PushPlan,
  SystemInfo,
  TurnRecord,
  WorkspaceEntry,
} from './types';

export interface DesktopConfig {
  baseUrl: string;
  token: string;
}

export interface RemoteTargetConfig {
  profileId?: string;
  baseUrl: string; // empty = same-origin or Wails loopback
  bearerToken: string;
  useWasmAccel: boolean;
  workspaceRoot?: string;
  username?: string;
}

export interface IssuedTokenMeta {
  username?: string;
  role?: string;
  aiAccess?: boolean;
  authKind?: 'bearer' | 'account';
  rememberMe?: boolean;
}

export interface UnauthorizedEvent {
  profileId?: string;
  baseUrl: string;
  bearerToken: string;
  path: string;
}

export function isWailsDesktopEnv(): boolean {
  return typeof window !== 'undefined' && Boolean((window as unknown as { runtime?: { EventsOn?: unknown } }).runtime?.EventsOn);
}

let desktopCfgPromise: Promise<DesktopConfig> | null = null;

export function resolveDesktopConfig(): Promise<DesktopConfig> {
  if (desktopCfgPromise) return desktopCfgPromise;
  desktopCfgPromise = (async () => {
    if (isWailsDesktopEnv()) {
      const da = (window as unknown as { go?: { main?: { DesktopApp?: { GetLocalConfig?: () => Promise<DesktopConfig>; GetLocalBaseURL?: () => Promise<string> } } } }).go?.main?.DesktopApp;
      if (da?.GetLocalConfig) {
        try {
          const c = await da.GetLocalConfig();
          if (c?.baseUrl) return c;
        } catch { /* fallback */ }
      }
      if (da?.GetLocalBaseURL) {
        try {
          const u = await da.GetLocalBaseURL();
          if (u) return { baseUrl: u, token: '' };
        } catch { /* fallback */ }
      }
    }
    return { baseUrl: '', token: '' };
  })();
  return desktopCfgPromise;
}

export class RemoteDirectBackend implements StudioBackend {
  public readonly kind = 'remote' as const;
  private getTarget: () => Promise<RemoteTargetConfig>;
  private onTokenIssued?: (token: string, meta?: IssuedTokenMeta) => Promise<void> | void;
  private onUnauthorized?: (ev: UnauthorizedEvent) => void;

  constructor(
    getTarget: () => Promise<RemoteTargetConfig>,
    onTokenIssued?: (token: string, meta?: IssuedTokenMeta) => Promise<void> | void,
    onUnauthorized?: (ev: UnauthorizedEvent) => void
  ) {
    this.getTarget = getTarget;
    this.onTokenIssued = onTokenIssued;
    this.onUnauthorized = onUnauthorized;
  }

  /** Captures an immutable snapshot of the active remote server target for a scoped operation. */
  public async snapshotTarget(): Promise<RemoteTargetConfig> {
    const t = await this.getTarget();
    return { ...t };
  }

  /** Returns a lightweight facade whose requests are strictly pinned to `pinned` (immune to live node switches). */
  public withPinnedTarget(pinned: RemoteTargetConfig): RemoteDirectBackend {
    const frozen: RemoteTargetConfig = { ...pinned };
    return new RemoteDirectBackend(async () => frozen, this.onTokenIssued, this.onUnauthorized);
  }

  private async rawFetchWithTarget(path: string, init?: RequestInit): Promise<{ res: Response; tgt: RemoteTargetConfig }> {
    const tgt = await this.getTarget();
    const headers = new Headers(init?.headers);
    let baseUrl = tgt.baseUrl;
    let crossOrigin = false;

    if (!baseUrl && isWailsDesktopEnv()) {
      const dcfg = await resolveDesktopConfig();
      baseUrl = dcfg.baseUrl;
      if (dcfg.token) headers.set('X-Tymp-Desktop-Token', dcfg.token);
    } else if (baseUrl) {
      crossOrigin = typeof location === 'undefined' || !baseUrl.startsWith(location.origin);
    }

    if (tgt.bearerToken) {
      headers.set('Authorization', `Bearer ${tgt.bearerToken}`);
    }

    const url = baseUrl ? baseUrl + path : path;
    const res = await fetch(url, {
      credentials: crossOrigin ? 'omit' : 'include',
      ...init,
      headers,
    });
    if (
      res.status === 401 &&
      !path.startsWith('/api/v1/auth/login') &&
      !path.startsWith('/api/v1/auth/register') &&
      !path.startsWith('/api/v1/cloud/')
    ) {
      this.onUnauthorized?.({
        profileId: tgt.profileId,
        baseUrl: tgt.baseUrl,
        bearerToken: tgt.bearerToken,
        path,
      });
    }
    return { res, tgt };
  }

  public async rawFetch(path: string, init?: RequestInit): Promise<Response> {
    const { res } = await this.rawFetchWithTarget(path, init);
    return res;
  }

  private async reqJSON<T>(path: string, init?: RequestInit): Promise<T> {
    const headers = new Headers(init?.headers);
    if (!headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    const { res } = await this.rawFetchWithTarget(path, { ...init, headers });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      let payload: Record<string, unknown> | null = null;
      try {
        const j = await res.json();
        if (j && typeof j === 'object') {
          payload = j as Record<string, unknown>;
          if (typeof payload.error === 'string' && payload.error) msg = payload.error;
        }
      } catch {
        try {
          const t = await res.text();
          if (t.trim()) msg = t.trim().slice(0, 200);
        } catch { /* ignore */ }
      }
      const err = new Error(msg) as ApiError;
      err.status = res.status;
      if (payload) {
        if (typeof payload.code === 'string') err.code = payload.code;
        if (typeof payload.currentSha256 === 'string') err.currentSha256 = payload.currentSha256;
        if (typeof payload.expectedSha256 === 'string') err.expectedSha256 = payload.expectedSha256;
        if (typeof payload.mtime === 'string') err.mtime = payload.mtime;
      }
      throw err;
    }
    return res.json() as Promise<T>;
  }

  public async soundFontRequest(): Promise<{ url: string; headers: Record<string, string> }> {
    const tgt = await this.getTarget();
    if (!tgt.baseUrl && isWailsDesktopEnv()) {
      const cfg = await resolveDesktopConfig();
      return {
        url: (cfg.baseUrl || '') + '/api/v1/audio/soundfont',
        headers: cfg.token ? { 'X-Tymp-Desktop-Token': cfg.token } : {},
      };
    }
    return {
      url: (tgt.baseUrl || '') + '/api/v1/audio/soundfont',
      headers: tgt.bearerToken ? { Authorization: `Bearer ${tgt.bearerToken}` } : {},
    };
  }

  public authStatus() {
    return this.reqJSON<AuthStatus>('/api/v1/auth/status');
  }

  public async login(secret: string, rememberMe = true): Promise<AuthSessionResult> {
    const tgt = await this.getTarget();
    const useTokenMode = Boolean(tgt.baseUrl) || isCapacitorNative();
    const res = await this.reqJSON<AuthSessionResult>('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify(useTokenMode ? { secret, mode: 'token', rememberMe } : { secret, rememberMe }),
    });
    if (res.token && this.onTokenIssued) {
      await this.onTokenIssued(res.token, {
        username: res.username,
        role: res.role,
        aiAccess: res.aiAccess ?? true,
        authKind: 'bearer',
        rememberMe: typeof res.rememberMe === 'boolean' ? res.rememberMe : rememberMe,
      });
    }
    return res;
  }

  public async loginAccount(username: string, password: string, rememberMe = true): Promise<AuthSessionResult> {
    const tgt = await this.getTarget();
    const useTokenMode = Boolean(tgt.baseUrl) || isCapacitorNative();
    const payload = useTokenMode
      ? { username: username.trim(), password, mode: 'token', rememberMe }
      : { username: username.trim(), password, rememberMe };
    const res = await this.reqJSON<AuthSessionResult>('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    if (res.token && this.onTokenIssued) {
      await this.onTokenIssued(res.token, {
        username: res.username || username.trim().toLowerCase(),
        role: res.role || 'user',
        aiAccess: Boolean(res.aiAccess),
        authKind: 'account',
        rememberMe: typeof res.rememberMe === 'boolean' ? res.rememberMe : rememberMe,
      });
    }
    return res;
  }

  public async registerAccount(
    username: string,
    password: string,
    inviteCode = '',
    rememberMe = true
  ): Promise<AuthSessionResult> {
    const tgt = await this.getTarget();
    const useTokenMode = Boolean(tgt.baseUrl) || isCapacitorNative();
    const payload = {
      username: username.trim(),
      password,
      rememberMe,
      ...(inviteCode.trim() ? { inviteCode: inviteCode.trim() } : {}),
      ...(useTokenMode ? { mode: 'token' } : {}),
    };
    const res = await this.reqJSON<AuthSessionResult>('/api/v1/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    if (res.token && this.onTokenIssued) {
      await this.onTokenIssued(res.token, {
        username: res.username || username.trim().toLowerCase(),
        role: res.role || 'user',
        aiAccess: Boolean(res.aiAccess),
        authKind: 'account',
        rememberMe: typeof res.rememberMe === 'boolean' ? res.rememberMe : rememberMe,
      });
    }
    return res;
  }

  public redeemInviteCode(inviteCode: string) {
    return this.reqJSON<{ ok: boolean; aiAccess: boolean; username?: string }>('/api/v1/auth/redeem-invite', {
      method: 'POST',
      body: JSON.stringify({ inviteCode: inviteCode.trim() }),
    });
  }

  public logout() {
    return this.reqJSON<{ ok: boolean }>('/api/v1/auth/logout', { method: 'POST' });
  }

  public systemInfo(refresh = false) {
    return this.reqJSON<SystemInfo>(refresh ? '/api/v1/system?refresh=1' : '/api/v1/system');
  }

  public async instruments(): Promise<InstrumentCatalog> {
    const tgt = await this.getTarget();
    if (tgt.useWasmAccel && wasmCore.isSupported()) {
      try {
        return await wasmCore.listInstruments();
      } catch { /* fall back to remote server */ }
    }
    try {
      return await this.reqJSON<InstrumentCatalog>('/api/v1/instruments');
    } catch (err) {
      if (wasmCore.isSupported()) {
        return await wasmCore.listInstruments();
      }
      throw err;
    }
  }

  public syncManifest() {
    return this.reqJSON<{ workspaceRoot: string; generatedAt: string; entries: SyncManifestEntry[] }>('/api/v1/sync/manifest');
  }

  public issueWsTicket() {
    return this.reqJSON<{ ticket: string; expiresAt: string; ttlSeconds: number }>('/api/v1/auth/ws-ticket', {
      method: 'POST',
    });
  }

  public listFiles(dir = '') {
    return this.reqJSON<{ files: WorkspaceEntry[] }>(`/api/v1/files?dir=${encodeURIComponent(dir)}`).then(
      (r) => r.files ?? []
    );
  }

  public openFileRaw(path: string) {
    return this.reqJSON<FileReadResult>(`/api/v1/file?path=${encodeURIComponent(path)}&raw=1`);
  }

  public async openFile(path: string): Promise<FileReadResult> {
    const tgt = await this.getTarget();
    if (tgt.useWasmAccel && wasmCore.isSupported()) {
      try {
        const raw = await this.openFileRaw(path);
        const ast = await wasmCore.parseAST(raw.content, false);
        return { ...raw, ast, parseError: undefined };
      } catch {
        // Fallback to standard /api/v1/file if older server or WASM asset unavailable
      }
    }
    const res = await this.reqJSON<FileReadResult>(`/api/v1/file?path=${encodeURIComponent(path)}`);
    if (res.parseError && wasmCore.isSupported()) {
      try {
        const ast = await wasmCore.parseAST(res.content, false);
        return { ...res, ast, parseError: undefined };
      } catch { /* keep server parseError */ }
    }
    return res;
  }

  public saveFile(
    path: string,
    content: string,
    reason = 'save',
    opts?: { expectedSha256?: string; workspaceRoot?: string; force?: boolean; createOnly?: boolean }
  ) {
    const headers: Record<string, string> = {};
    if (opts?.createOnly && !opts.force) {
      headers['If-None-Match'] = '*';
    } else if (opts?.expectedSha256 && !opts.force) {
      headers['If-Match'] = `"${opts.expectedSha256}"`;
    }
    return this.reqJSON<{ ok: boolean; sha256: string }>('/api/v1/file', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        path,
        content,
        reason,
        ...(opts?.expectedSha256 && !opts?.createOnly ? { expectedSha256: opts.expectedSha256 } : {}),
        ...(opts?.workspaceRoot ? { workspaceRoot: opts.workspaceRoot } : {}),
        ...(opts?.force ? { force: true } : {}),
        ...(opts?.createOnly && !opts?.force ? { createOnly: true } : {}),
      }),
    });
  }

  public deleteFile(path: string, opts?: { expectedSha256?: string; workspaceRoot?: string }) {
    const headers: Record<string, string> = {};
    const params = new URLSearchParams({ path });
    if (opts?.expectedSha256) {
      headers['If-Match'] = `"${opts.expectedSha256}"`;
      params.set('expectedSha256', opts.expectedSha256);
    }
    if (opts?.workspaceRoot) {
      params.set('workspaceRoot', opts.workspaceRoot);
    }
    return this.reqJSON<{ ok: boolean; alreadyDeleted?: boolean }>(`/api/v1/file?${params.toString()}`, {
      method: 'DELETE',
      headers,
    });
  }

  public createScore(path: string, spec: Record<string, unknown>) {
    return this.reqJSON<FileReadResult>('/api/v1/file/new', {
      method: 'POST',
      body: JSON.stringify({ path, spec }),
    });
  }

  public saveMeta(
    path: string,
    meta: ProjectMeta,
    opts?: { workspaceRoot?: string; keepalive?: boolean }
  ) {
    return this.reqJSON<{ ok: boolean }>('/api/v1/file/meta', {
      method: 'PUT',
      keepalive: opts?.keepalive,
      body: JSON.stringify({
        path,
        meta,
        ...(opts?.workspaceRoot ? { workspaceRoot: opts.workspaceRoot } : {}),
      }),
    });
  }

  public listSnapshots(path: string) {
    return this.reqJSON<{ snapshots: SnapshotInfo[] }>(`/api/v1/file/snapshots?path=${encodeURIComponent(path)}`).then(
      (r) => r.snapshots ?? []
    );
  }

  public readSnapshot(path: string, snapId: string) {
    return this.reqJSON<{ content: string }>(
      `/api/v1/file/snapshot-content?path=${encodeURIComponent(path)}&snapId=${encodeURIComponent(snapId)}`
    );
  }

  public restoreSnapshot(path: string, snapId: string) {
    return this.reqJSON<FileReadResult>('/api/v1/file/restore', {
      method: 'POST',
      body: JSON.stringify({ path, snapId }),
    });
  }

  public async parseAST(content: string, noLyrics = false): Promise<AstResponse> {
    const tgt = await this.getTarget();
    if (tgt.useWasmAccel && wasmCore.isSupported()) {
      try {
        return await wasmCore.parseAST(content, noLyrics);
      } catch {
        // seamlessly fallback to remote C daemon if WASM asset unavailable
      }
    }
    return this.reqJSON<AstResponse>('/api/v1/ast', {
      method: 'POST',
      body: JSON.stringify({ content, noLyrics }),
    });
  }

  public runTool(content: string, subcmd: string, args: string[] = []) {
    return this.reqJSON<{ content: string; log: string; ast: AstResponse }>('/api/v1/tool', {
      method: 'POST',
      body: JSON.stringify({ content, subcmd, args }),
    });
  }

  public renderJianpu(
    content: string,
    options: { workIdx?: number; voiceIndices?: number[]; measuresPerRow?: number; showChords?: boolean; showLyrics?: boolean; showFretboards?: boolean }
  ) {
    return this.reqJSON<{ pages: string[]; html: string }>('/api/v1/jianpu', {
      method: 'POST',
      body: JSON.stringify({ content, options }),
    });
  }

  public async exportMusicXMLText(content: string, workIdx = 0): Promise<string> {
    const fetchServerXml = async (): Promise<string> => {
      const res = await this.rawFetch('/api/v1/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          srcPath: 'score.tymp',
          content,
          download: true,
          request: { format: 'musicxml', workIdx },
        }),
      });
      if (!res.ok) {
        let detail = `MusicXML HTTP ${res.status}`;
        try {
          const j = await res.json();
          if (j && typeof j.error === 'string' && j.error) detail = j.error;
        } catch { /* ignore */ }
        throw new Error(detail);
      }
      const txt = await res.text();
      const trimmed = txt.trimStart();
      if (!trimmed.startsWith('<')) {
        throw new Error('服务端返回的 MusicXML 格式异常');
      }
      return txt;
    };

    // On Wails Desktop, prefer the local native C99 engine directly over 127.0.0.1 loopback:
    // faster and immune to WebView2 AssetServer module-worker WASM stalls.
    if (isWailsDesktopEnv()) {
      try {
        return await fetchServerXml();
      } catch (nativeErr) {
        if (wasmCore.isSupported()) {
          try {
            const bytes = await wasmCore.exportMusicXML(content, { workIdx });
            const txt = new TextDecoder('utf-8').decode(bytes);
            if (txt.trimStart().startsWith('<')) return txt;
          } catch { /* rethrow native error below */ }
        }
        throw nativeErr;
      }
    }

    if (wasmCore.isSupported()) {
      try {
        const bytes = await wasmCore.exportMusicXML(content, { workIdx });
        const txt = new TextDecoder('utf-8').decode(bytes);
        if (txt.trimStart().startsWith('<')) return txt;
      } catch {
        /* fall back to server */
      }
    }
    return fetchServerXml();
  }

  public exportToWorkspace(srcPath: string, content: string, request: Record<string, unknown>) {
    return this.reqJSON<{ ok: boolean; outPath: string; log: string }>('/api/v1/export', {
      method: 'POST',
      body: JSON.stringify({ srcPath, content, download: false, request }),
    });
  }

  public async exportDownload(
    srcPath: string,
    content: string,
    request: Record<string, unknown>,
    fallbackName: string
  ): Promise<string> {
    if (isWailsDesktopEnv()) {
      const da = (window as unknown as { go?: { main?: { DesktopApp?: { SaveExportFile?: (a: string, b: string, c: string) => Promise<string> } } } }).go?.main?.DesktopApp;
      if (da?.SaveExportFile) {
        return da.SaveExportFile(fallbackName, JSON.stringify(request), content);
      }
    }
    const res = await this.rawFetch('/api/v1/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ srcPath, content, download: true, request }),
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const j = await res.json();
        if (j?.error) msg = j.error;
      } catch { /* ignore */ }
      throw new Error(msg);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    let dlName = fallbackName;
    const cd = res.headers.get('Content-Disposition') || '';
    const utf8M = cd.match(/filename\*\s*=\s*UTF-8''([^;\r\n]+)/i);
    if (utf8M && utf8M[1]) {
      try { dlName = decodeURIComponent(utf8M[1].trim()); } catch { /* keep */ }
    } else {
      const asciiM = cd.match(/filename\s*=\s*"([^"]+)"/i);
      if (asciiM && asciiM[1]) dlName = asciiM[1].trim();
    }
    const ctype = res.headers.get('Content-Type') || 'application/octet-stream';
    if (ctype.toLowerCase().includes('application/zip') && !dlName.toLowerCase().endsWith('.zip')) {
      dlName = dlName.replace(/\.[^.]+$/, '') + '.zip';
    }
    return exportNativeFile(dlName, bytes, ctype);
  }

  public async importUpload(
    file: File,
    targetPath = '',
    parts = '',
    svpOptions?: import('../import/svpToTymp').SvpImportOptions
  ) {
    const buf = await file.arrayBuffer();
    if (buf.byteLength === 0) {
      throw new Error(`文件 "${file.name}" 为空（0 字节），已拒绝导入`);
    }
    const headers: Record<string, string> = {
      'Content-Type': 'application/octet-stream',
      'X-Filename': encodeURIComponent(file.name),
    };
    if (parts) headers['X-Parts'] = parts;
    const effectiveTarget = targetPath || svpOptions?.targetPath || '';
    if (effectiveTarget) headers['X-Target-Path'] = encodeURIComponent(effectiveTarget);
    if (svpOptions) headers['X-Svp-Options'] = encodeURIComponent(JSON.stringify(svpOptions));

    const res = await this.rawFetch('/api/v1/import', {
      method: 'POST',
      headers,
      body: buf,
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const j = await res.json();
        if (j?.error) msg = j.error;
      } catch { /* ignore */ }
      throw new Error(msg);
    }
    return res.json() as Promise<{ file: FileReadResult; log: string }>;
  }

  public sv2Instances() {
    return this.reqJSON<Sv2InstancesResponse>('/api/v1/sv2/instances');
  }
  public sv2SetBridgeDir(dir: string) {
    return this.reqJSON<Sv2InstancesResponse>('/api/v1/sv2/bridge-dir', {
      method: 'POST',
      body: JSON.stringify({ dir }),
    });
  }
  public sv2Prepare(body: {
    content: string;
    opts: Record<string, unknown>;
    instanceId: string;
    fileGuardKey?: string;
    trackMap?: number[];
  }) {
    return this.reqJSON<Sv2PushPlan>('/api/v1/sv2/prepare', { method: 'POST', body: JSON.stringify(body) });
  }
  public sv2Confirm(confirmToken: string) {
    return this.reqJSON<{
      ok: boolean;
      tracksUpdated: number;
      notesWritten: number;
      polyphoneHints: { track: string; index: number; lyric: string; hint: string }[];
    }>('/api/v1/sv2/confirm', { method: 'POST', body: JSON.stringify({ confirmToken }) });
  }

  public aiStatus() {
    return this.reqJSON<{ status: SystemInfo['ai']; elevated: boolean; elevatedUntil: string }>('/api/v1/ai/status');
  }
  public aiModels(refresh = false) {
    const q = refresh ? '?refresh=1' : '';
    return this.reqJSON<{
      models: { id: string; name: string }[];
      defaultModel: string;
      lastUsedModel: string;
      error?: string;
    }>(`/api/v1/ai/models${q}`);
  }
  public aiElevate(secret: string, ttlMinutes = 60) {
    return this.reqJSON<{ ok: boolean; elevatedUntil: string }>('/api/v1/ai/elevate', {
      method: 'POST',
      body: JSON.stringify({ secret, ttlMinutes }),
    });
  }
  public aiChat(req: {
    filePath: string;
    currentText: string;
    prompt: string;
    conversationId?: string;
    model?: string;
    effort?: string;
    permission: PermissionMode;
    sv2AutoPush?: boolean;
    extraDirs?: string[];
    selectionNote?: string;
  }) {
    return this.reqJSON<{ turnId: string }>('/api/v1/ai/chat', { method: 'POST', body: JSON.stringify(req) });
  }
  public aiKill(turnId: string) {
    return this.reqJSON<{ killed: boolean }>('/api/v1/ai/kill', { method: 'POST', body: JSON.stringify({ turnId }) });
  }
  public aiAcceptProposal(id: string) {
    return this.reqJSON<PatchProposal>(`/api/v1/ai/proposals/${encodeURIComponent(id)}/accept`, { method: 'POST' });
  }
  public aiRejectProposal(id: string) {
    return this.reqJSON<PatchProposal>(`/api/v1/ai/proposals/${encodeURIComponent(id)}/reject`, { method: 'POST' });
  }
  public aiRollbackTurn(turnId: string) {
    return this.reqJSON<TurnRecord>(`/api/v1/ai/turns/${encodeURIComponent(turnId)}/rollback`, { method: 'POST' });
  }
  public aiGetArtifact(id: string) {
    return this.reqJSON<AiArtifactContent>(`/api/v1/ai/artifacts/${encodeURIComponent(id)}`);
  }
  public aiOpenArtifactExternal(id: string) {
    return this.reqJSON<{ ok: boolean }>(`/api/v1/ai/artifacts/${encodeURIComponent(id)}/open-external`, {
      method: 'POST',
    });
  }

  public subscribeEvents(handlers: EventHandlers): () => void {
    const winRuntime = (window as unknown as { runtime?: { EventsOn: (n: string, cb: (d: unknown) => void) => () => void } }).runtime;
    if (isWailsDesktopEnv() && winRuntime) {
      const u1 = winRuntime.EventsOn('tymp:ai', (d) => handlers.onAi?.(d as AiStreamEvent));
      const u2 = winRuntime.EventsOn('tymp:file_changed', (d) =>
        handlers.onFileChanged?.(d as { path: string; source: string; sha256?: string })
      );
      const u3 = winRuntime.EventsOn('tymp:workspace_changed', (d) =>
        handlers.onWorkspaceChanged?.(d as { root: string })
      );
      const u4 = winRuntime.EventsOn('tymp:cloud_status', (d) =>
        handlers.onCloudStatus?.(d as DesktopCloudStatus)
      );
      const u5 = winRuntime.EventsOn('tymp:request_close', (d) =>
        handlers.onRequestClose?.((d as { filePath?: string }) ?? {})
      );
      return () => {
        u1?.();
        u2?.();
        u3?.();
        u4?.();
        u5?.();
      };
    }

    let closed = false;
    let ws: WebSocket | null = null;
    let retry = 800;
    let timer: number | undefined;

    const connect = async () => {
      if (closed) return;
      try {
        const tgt = await this.snapshotTarget();
        const pinned = this.withPinnedTarget(tgt);
        let wsUrl: string;
        if (tgt.baseUrl) {
          const u = new URL(tgt.baseUrl);
          const proto = u.protocol === 'https:' ? 'wss:' : 'ws:';
          // SECURITY: NEVER place permanent Bearer tokens/secrets in WebSocket URL!
          // Exchange for a 30-second one-time ticket via POST /api/v1/auth/ws-ticket.
          let qs = '';
          if (tgt.bearerToken) {
            try {
              const t = await pinned.issueWsTicket();
              qs = `?ticket=${encodeURIComponent(t.ticket)}`;
            } catch (err) {
              if ((err as ApiError)?.status === 401) {
                // Expired/revoked session token: stop retrying immediately (onUnauthorized already fired).
                closed = true;
                return;
              }
              scheduleRetry();
              return;
            }
          }
          wsUrl = `${proto}//${u.host}/api/v1/ws${qs}`;
        } else {
          const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
          wsUrl = `${proto}//${location.host}/api/v1/ws`;
        }
        if (closed) return;
        const sock = new WebSocket(wsUrl);
        ws = sock;
        sock.onopen = () => {
          if (closed) {
            sock.close();
            return;
          }
          retry = 800;
        };
        sock.onmessage = (m) => {
          if (closed) return;
          try {
            const ev = JSON.parse(m.data);
            if (ev.topic === 'ai') handlers.onAi?.(ev.data);
            else if (ev.topic === 'file_changed') handlers.onFileChanged?.(ev.data);
            else if (ev.topic === 'workspace_changed') handlers.onWorkspaceChanged?.(ev.data);
          } catch { /* ignore */ }
        };
        sock.onclose = () => {
          if (closed) return;
          scheduleRetry();
        };
        sock.onerror = () => { /* close fires next */ };
      } catch {
        scheduleRetry();
      }
    };

    const scheduleRetry = () => {
      if (closed) return;
      timer = window.setTimeout(() => void connect(), retry);
      retry = Math.min(retry * 1.8, 12000);
    };

    void connect();
    return () => {
      closed = true;
      if (timer) clearTimeout(timer);
      ws?.close();
    };
  }
}
