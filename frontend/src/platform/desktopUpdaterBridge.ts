/**
 * Zero-store, zero-API-client Desktop (Wails) native updater bridge.
 * Talks directly to the Desktop-only loopback `/api/v1/desktop/update/*` API
 * (authenticated via per-session `X-Tymp-Desktop-Token`) and Wails runtime events,
 * so both AppUpdateModal and the zero-store CrashRecoveryPanel can check, download,
 * SHA-256 verify, and launch Windows installers cleanly with zero CORS issues.
 */

export interface DesktopUpdateProgress {
  phase: 'idle' | 'connecting' | 'downloading' | 'verifying' | 'ready' | 'error' | 'cancelled';
  downloaded: number;
  total: number;
  percent: number;
  fileName?: string;
  version?: string;
  resumed?: boolean;
  error?: string;
}

export interface DesktopDownloadResult {
  status: 'ready';
  fileName: string;
  filePath: string;
  kind: 'installer' | 'portable-zip';
  bytes: number;
  sha256: string;
  sha256Verified: boolean;
  version: string;
}

export interface DesktopUpdaterStatus {
  platform: string;
  arch: string;
  canInstall: boolean;
  downloading: boolean;
  progress: DesktopUpdateProgress;
  readyFile?: DesktopDownloadResult | null;
}

interface WailsDesktopWindow {
  runtime?: {
    EventsOn?: (eventName: string, cb: (data: unknown) => void) => () => void;
    BrowserOpenURL?: (url: string) => void;
  };
  go?: {
    main?: {
      DesktopApp?: {
        GetLocalConfig?: () => Promise<{ baseUrl?: string; token?: string }>;
        GetLocalBaseURL?: () => Promise<string>;
      };
    };
  };
}

let cachedCfg: Promise<{ baseUrl: string; token: string }> | null = null;

async function resolveDesktopLoopbackConfig(): Promise<{ baseUrl: string; token: string }> {
  if (cachedCfg) return cachedCfg;
  cachedCfg = (async () => {
    if (typeof window !== 'undefined') {
      const da = (window as unknown as WailsDesktopWindow).go?.main?.DesktopApp;
      if (da?.GetLocalConfig) {
        try {
          const c = await da.GetLocalConfig();
          if (c && c.baseUrl) {
            return { baseUrl: c.baseUrl, token: c.token || '' };
          }
        } catch {
          /* fall through */
        }
      }
      if (da?.GetLocalBaseURL) {
        try {
          const u = await da.GetLocalBaseURL();
          if (u) return { baseUrl: u, token: '' };
        } catch {
          /* fall through */
        }
      }
    }
    return { baseUrl: '', token: '' };
  })();
  return cachedCfg;
}

export function isDesktopUpdateSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean((window as unknown as WailsDesktopWindow).runtime?.EventsOn)
  );
}

async function desktopUpdateRequest<T>(
  path: string,
  method: 'GET' | 'POST',
  body?: unknown,
  timeoutMs = 15_000
): Promise<T> {
  const cfg = await resolveDesktopLoopbackConfig();
  const base = (cfg.baseUrl || '').replace(/\/+$/, '');
  const headers: Record<string, string> = {};
  if (cfg.token) headers['X-Tymp-Desktop-Token'] = cfg.token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const ctrl = new AbortController();
  const timer = timeoutMs > 0 ? globalThis.setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      /* plain text error */
    }
    if (!res.ok) {
      const msg = typeof parsed.error === 'string' && parsed.error ? parsed.error : text || `HTTP ${res.status}`;
      throw new Error(msg);
    }
    return parsed as T;
  } finally {
    if (timer !== null) globalThis.clearTimeout(timer);
  }
}

export async function desktopFetchReleaseText(
  url: string
): Promise<{ status: number; contentType: string; finalUrl: string; text: string } | null> {
  if (!isDesktopUpdateSupported()) return null;
  return desktopUpdateRequest('/api/v1/desktop/update/fetch-text', 'POST', { url }, 18_000);
}

export async function desktopGetUpdateStatus(): Promise<DesktopUpdaterStatus | null> {
  if (!isDesktopUpdateSupported()) return null;
  try {
    return await desktopUpdateRequest<DesktopUpdaterStatus>('/api/v1/desktop/update/status', 'GET', undefined, 6_000);
  } catch {
    return null;
  }
}

export async function desktopDownloadUpdate(req: {
  url: string;
  version: string;
  fileName?: string;
  expectedSha256?: string;
}): Promise<DesktopDownloadResult> {
  if (!isDesktopUpdateSupported()) {
    throw new Error('当前环境不支持桌面原生下载更新');
  }
  return desktopUpdateRequest<DesktopDownloadResult>('/api/v1/desktop/update/download', 'POST', req, 0);
}

export async function desktopStartBackgroundDownload(req: {
  url: string;
  version: string;
  fileName?: string;
  expectedSha256?: string;
}): Promise<DesktopUpdaterStatus> {
  if (!isDesktopUpdateSupported()) {
    throw new Error('当前环境不支持桌面后台下载更新');
  }
  return desktopUpdateRequest<DesktopUpdaterStatus>('/api/v1/desktop/update/download-start', 'POST', req, 15_000);
}

export async function desktopCancelUpdateDownload(): Promise<void> {
  if (!isDesktopUpdateSupported()) return;
  try {
    await desktopUpdateRequest('/api/v1/desktop/update/cancel', 'POST', {}, 5_000);
  } catch {
    /* ignore */
  }
}

export async function desktopLaunchInstaller(opts: {
  fileName: string;
  silent?: boolean;
  quitAfterLaunch?: boolean;
}): Promise<{ ok: boolean; launched: string; quitting: boolean }> {
  if (!isDesktopUpdateSupported()) {
    throw new Error('当前环境不支持启动 Windows 安装程序');
  }
  return desktopUpdateRequest('/api/v1/desktop/update/launch', 'POST', opts, 10_000);
}

export async function desktopRevealDownloadedUpdate(fileName: string): Promise<void> {
  if (!isDesktopUpdateSupported()) return;
  await desktopUpdateRequest('/api/v1/desktop/update/reveal', 'POST', { fileName }, 8_000);
}

export async function desktopOpenExternalUrl(url: string): Promise<void> {
  if (!isDesktopUpdateSupported()) {
    window.open(url, '_blank', 'noopener,noreferrer');
    return;
  }
  const rt = (window as unknown as WailsDesktopWindow).runtime;
  if (typeof rt?.BrowserOpenURL === 'function') {
    rt.BrowserOpenURL(url);
    return;
  }
  await desktopUpdateRequest('/api/v1/desktop/update/open-url', 'POST', { url }, 8_000);
}

export function subscribeDesktopUpdateProgress(cb: (ev: DesktopUpdateProgress) => void): () => void {
  if (!isDesktopUpdateSupported()) return () => {};
  const rt = (window as unknown as WailsDesktopWindow).runtime;
  if (typeof rt?.EventsOn !== 'function') return () => {};
  try {
    const off = rt.EventsOn('tymp:desktop_update_progress', (data) => {
      if (data && typeof data === 'object') {
        cb(data as DesktopUpdateProgress);
      }
    });
    return typeof off === 'function' ? off : () => {};
  } catch {
    return () => {};
  }
}
