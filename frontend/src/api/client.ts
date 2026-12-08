import type {
  AiStreamEvent,
  AstResponse,
  AuthStatus,
  FileReadResult,
  InstrumentCatalog,
  PatchProposal,
  PermissionMode,
  ProjectMeta,
  SnapshotInfo,
  Sv2Instance,
  Sv2PushPlan,
  SystemInfo,
  TurnRecord,
  WorkspaceEntry,
} from './types';

declare global {
  interface Window {
    runtime?: {
      EventsOn: (eventName: string, cb: (data: unknown) => void) => () => void;
    };
    go?: {
      main?: {
        DesktopApp?: {
          GetLocalBaseURL: () => Promise<string>;
          PickImportFile: () => Promise<string>;
          SaveExportDialog: (defName: string) => Promise<string>;
        };
      };
    };
  }
}

export function isWailsDesktop(): boolean {
  return typeof window !== 'undefined' && Boolean(window.runtime?.EventsOn);
}

let cachedBase = '';
export async function resolveApiBase(): Promise<string> {
  if (cachedBase) return cachedBase;
  if (isWailsDesktop() && window.go?.main?.DesktopApp?.GetLocalBaseURL) {
    try {
      const u = await window.go.main.DesktopApp.GetLocalBaseURL();
      if (u) {
        cachedBase = u;
        return cachedBase;
      }
    } catch {
      // fall through to relative /api
    }
  }
  return '';
}

async function reqJSON<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    ...init,
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const j = await res.json();
      if (j?.error) msg = j.error;
    } catch {
      // ignore
    }
    const err = new Error(msg) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return res.json() as Promise<T>;
}

export const api = {
  authStatus: () => reqJSON<AuthStatus>('/api/v1/auth/status'),
  login: (secret: string) =>
    reqJSON<{ ok: boolean; expiresAt: string }>('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ secret }),
    }),
  logout: () => reqJSON<{ ok: boolean }>('/api/v1/auth/logout', { method: 'POST' }),
  systemInfo: () => reqJSON<SystemInfo>('/api/v1/system'),
  instruments: () => reqJSON<InstrumentCatalog>('/api/v1/instruments'),

  listFiles: (dir = '') =>
    reqJSON<{ files: WorkspaceEntry[] }>(`/api/v1/files?dir=${encodeURIComponent(dir)}`).then(
      (r) => r.files ?? []
    ),
  openFile: (path: string) =>
    reqJSON<FileReadResult>(`/api/v1/file?path=${encodeURIComponent(path)}`),
  saveFile: (path: string, content: string, reason = 'save') =>
    reqJSON<{ ok: boolean; sha256: string }>('/api/v1/file', {
      method: 'PUT',
      body: JSON.stringify({ path, content, reason }),
    }),
  deleteFile: (path: string) =>
    reqJSON<{ ok: boolean }>(`/api/v1/file?path=${encodeURIComponent(path)}`, { method: 'DELETE' }),
  createScore: (path: string, spec: Record<string, unknown>) =>
    reqJSON<FileReadResult>('/api/v1/file/new', {
      method: 'POST',
      body: JSON.stringify({ path, spec }),
    }),
  saveMeta: (path: string, meta: ProjectMeta) =>
    reqJSON<{ ok: boolean }>('/api/v1/file/meta', {
      method: 'PUT',
      body: JSON.stringify({ path, meta }),
    }),
  listSnapshots: (path: string) =>
    reqJSON<{ snapshots: SnapshotInfo[] }>(`/api/v1/file/snapshots?path=${encodeURIComponent(path)}`).then(
      (r) => r.snapshots ?? []
    ),
  restoreSnapshot: (path: string, snapId: string) =>
    reqJSON<FileReadResult>('/api/v1/file/restore', {
      method: 'POST',
      body: JSON.stringify({ path, snapId }),
    }),

  parseAST: (content: string, noLyrics = false) =>
    reqJSON<AstResponse>('/api/v1/ast', {
      method: 'POST',
      body: JSON.stringify({ content, noLyrics }),
    }),
  runTool: (content: string, subcmd: string, args: string[] = []) =>
    reqJSON<{ content: string; log: string; ast: AstResponse }>('/api/v1/tool', {
      method: 'POST',
      body: JSON.stringify({ content, subcmd, args }),
    }),
  renderJianpu: (
    content: string,
    options: { workIdx?: number; voiceIndices?: number[]; measuresPerRow?: number; showChords?: boolean; showLyrics?: boolean }
  ) =>
    reqJSON<{ pages: string[]; html: string }>('/api/v1/jianpu', {
      method: 'POST',
      body: JSON.stringify({ content, options }),
    }),

  exportToWorkspace: (srcPath: string, content: string, request: Record<string, unknown>) =>
    reqJSON<{ ok: boolean; outPath: string; log: string }>('/api/v1/export', {
      method: 'POST',
      body: JSON.stringify({ srcPath, content, download: false, request }),
    }),
  exportDownload: async (srcPath: string, content: string, request: Record<string, unknown>, fallbackName: string) => {
    const res = await fetch('/api/v1/export', {
      method: 'POST',
      credentials: 'include',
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
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fallbackName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  },

  importUpload: async (file: File, targetPath = '', parts = '') => {
    const fd = new FormData();
    fd.append('file', file);
    if (targetPath) fd.append('targetPath', targetPath);
    if (parts) fd.append('parts', parts);
    const res = await fetch('/api/v1/import', {
      method: 'POST',
      credentials: 'include',
      body: fd,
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
  },

  sv2Instances: () =>
    reqJSON<{ instances: Sv2Instance[]; bridgeDir: string }>('/api/v1/sv2/instances'),
  sv2Prepare: (body: {
    content: string;
    opts: Record<string, unknown>;
    instanceId: string;
    fileGuardKey?: string;
    trackMap?: number[];
  }) => reqJSON<Sv2PushPlan>('/api/v1/sv2/prepare', { method: 'POST', body: JSON.stringify(body) }),
  sv2Confirm: (confirmToken: string) =>
    reqJSON<{
      ok: boolean;
      tracksUpdated: number;
      notesWritten: number;
      polyphoneHints: { track: string; index: number; lyric: string; hint: string }[];
    }>('/api/v1/sv2/confirm', { method: 'POST', body: JSON.stringify({ confirmToken }) }),

  aiStatus: () =>
    reqJSON<{ status: SystemInfo['ai']; elevated: boolean; elevatedUntil: string }>('/api/v1/ai/status'),
  aiElevate: (secret: string, ttlMinutes = 60) =>
    reqJSON<{ ok: boolean; elevatedUntil: string }>('/api/v1/ai/elevate', {
      method: 'POST',
      body: JSON.stringify({ secret, ttlMinutes }),
    }),
  aiChat: (req: {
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
  }) => reqJSON<{ turnId: string }>('/api/v1/ai/chat', { method: 'POST', body: JSON.stringify(req) }),
  aiKill: (turnId: string) =>
    reqJSON<{ killed: boolean }>('/api/v1/ai/kill', { method: 'POST', body: JSON.stringify({ turnId }) }),
  aiAcceptProposal: (id: string) =>
    reqJSON<PatchProposal>(`/api/v1/ai/proposals/${encodeURIComponent(id)}/accept`, { method: 'POST' }),
  aiRejectProposal: (id: string) =>
    reqJSON<PatchProposal>(`/api/v1/ai/proposals/${encodeURIComponent(id)}/reject`, { method: 'POST' }),
  aiRollbackTurn: (turnId: string) =>
    reqJSON<TurnRecord>(`/api/v1/ai/turns/${encodeURIComponent(turnId)}/rollback`, { method: 'POST' }),
};

export function subscribeEvents(handlers: {
  onAi?: (ev: AiStreamEvent) => void;
  onFileChanged?: (info: { path: string; source: string }) => void;
}): () => void {
  if (isWailsDesktop() && window.runtime) {
    const u1 = window.runtime.EventsOn('tymp:ai', (d) => handlers.onAi?.(d as AiStreamEvent));
    const u2 = window.runtime.EventsOn('tymp:file_changed', (d) =>
      handlers.onFileChanged?.(d as { path: string; source: string })
    );
    return () => {
      u1?.();
      u2?.();
    };
  }
  let closed = false;
  let ws: WebSocket | null = null;
  let retry = 800;
  let timer: number | undefined;

  const connect = () => {
    if (closed) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${proto}//${location.host}/api/v1/ws`);
    ws.onopen = () => {
      retry = 800;
    };
    ws.onmessage = (m) => {
      try {
        const ev = JSON.parse(m.data);
        if (ev.topic === 'ai') handlers.onAi?.(ev.data);
        else if (ev.topic === 'file_changed') handlers.onFileChanged?.(ev.data);
      } catch {
        // ignore
      }
    };
    ws.onclose = () => {
      if (closed) return;
      timer = window.setTimeout(connect, retry);
      retry = Math.min(retry * 1.8, 12000);
    };
  };
  connect();
  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    ws?.close();
  };
}
