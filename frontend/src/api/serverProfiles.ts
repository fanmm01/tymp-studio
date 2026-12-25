/**
 * Multi-server profile manager & pairing string parser for Tymp Studio mobile/PWA.
 * Supports 3 explicit engine modes:
 *   - 'hybrid'  (Online sync + local WASM 0ms AST + offline syncOutbox replay + remote AI/MS4/SV2)
 *   - 'remote'  (Direct self-hosted server browsing/editing + optional local WASM AST acceleration)
 *   - 'offline' (Pure local standalone mode — OPFS/IDB/Capacitor Documents + C99 WASM)
 */
import { isCapacitorNative, secureGet, secureRemove, secureSet } from '../platform/mobileBridge';

export type EngineMode = 'hybrid' | 'remote' | 'offline';

export const DEFAULT_SERVER_HOST = 'xingxu-fz.fun';
export const LEGACY_DEFAULT_SERVER_HOST = '154.8.155.71';
export const DEFAULT_SERVER_PORT = 27865;
export const DEFAULT_WEB_SERVER_PORT = 27880;
export const DEFAULT_SERVER_PROFILE_ID = 'srv-default';
export const DEFAULT_SERVER_URL = `https://${DEFAULT_SERVER_HOST}`;
export const LEGACY_DEFAULT_SERVER_URL = `http://${LEGACY_DEFAULT_SERVER_HOST}:${DEFAULT_SERVER_PORT}`;
export const DEFAULT_SERVER_NAME = `默认服务端 (${DEFAULT_SERVER_HOST})`;

export function createDefaultServerProfile(): ServerProfile {
  return {
    id: DEFAULT_SERVER_PROFILE_ID,
    name: DEFAULT_SERVER_NAME,
    url: DEFAULT_SERVER_URL,
    authKind: 'none',
    useWasmAccel: true,
  };
}

export interface ServerProfile {
  id: string;
  name: string;
  url: string; // e.g. "http://154.8.155.71:27865" or "https://music.example.com"
  authKind: 'none' | 'bearer' | 'account';
  username?: string;
  aiAccess?: boolean;
  useWasmAccel?: boolean;
  workspaceRoot?: string;
  lastPingMs?: number;
  lastCapabilities?: {
    ms4: boolean;
    sf: boolean;
    agy: boolean;
    sv2: boolean;
    svpC: boolean;
  };
  lastConnectedAt?: string;
}

export interface PingResult {
  ok: boolean;
  latencyMs: number;
  authEnabled: boolean;
  authenticated: boolean;
  accountsEnabled?: boolean;
  allowRegister?: boolean;
  username?: string;
  role?: string;
  aiAccess?: boolean;
  version?: string;
  capabilities?: {
    ms4: boolean;
    sf: boolean;
    agy: boolean;
    sv2: boolean;
    svpC: boolean;
  };
  error?: string;
}

export interface EngineSettings {
  mode: EngineMode;
  activeServerId: string | null;
  useWasmAccelInRemote: boolean;
  profiles: ServerProfile[];
}

const STORAGE_KEY = 'tymp_studio_engine_settings_v1';
const REMEMBER_STORAGE_KEY = 'tymp_remember_account_v1';

export interface RememberedAccountPref {
  remember: boolean;
  username: string;
}

/**
 * Loads the user's "记住账号 (30天免登录)" preference & last username convenience prefill.
 * SECURITY: NEVER stores plaintext passwords or session tokens here.
 */
export function loadRememberedAccount(): RememberedAccountPref {
  const fallback: RememberedAccountPref = { remember: true, username: '' };
  if (typeof localStorage === 'undefined') return fallback;
  try {
    const raw = localStorage.getItem(REMEMBER_STORAGE_KEY);
    if (!raw) return fallback;
    const p = JSON.parse(raw) as Partial<RememberedAccountPref>;
    const remember = typeof p.remember === 'boolean' ? p.remember : true;
    const username = remember && typeof p.username === 'string' ? p.username.trim() : '';
    return { remember, username };
  } catch {
    return fallback;
  }
}

/**
 * Persists only the boolean remember preference and (when enabled) the username.
 * Plaintext passwords are NEVER persisted.
 */
export function saveRememberedAccount(remember: boolean, username = ''): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const payload: RememberedAccountPref = remember
      ? { remember: true, username: username.trim() }
      : { remember: false, username: '' };
    localStorage.setItem(REMEMBER_STORAGE_KEY, JSON.stringify(payload));
  } catch { /* ignore */ }
}

function defaultMode(): EngineMode {
  if (typeof window === 'undefined') return 'remote';
  // Native mobile APK starts in Hybrid mode pointing at the pre-seeded default server
  // (auto-falls back to local offline C99 WASM when the server is unreachable).
  if (isCapacitorNative()) return 'hybrid';
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return 'offline';
  return 'remote';
}

export function loadEngineSettings(): EngineSettings {
  const defaultProfile = createDefaultServerProfile();
  const isNative = typeof window !== 'undefined' && isCapacitorNative();
  const isFileOrigin = typeof window !== 'undefined' && window.location?.protocol === 'file:';
  const fallback: EngineSettings = {
    mode: defaultMode(),
    activeServerId: isNative || isFileOrigin ? defaultProfile.id : null,
    useWasmAccelInRemote: isNative || isFileOrigin,
    profiles: [defaultProfile],
  };
  if (typeof localStorage === 'undefined') return fallback;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const p = JSON.parse(raw) as Partial<EngineSettings>;
    let migrated = false;
    const rawProfiles = Array.isArray(p.profiles) ? p.profiles : fallback.profiles;
    const profiles = rawProfiles.map((prof) => {
      if (
        prof &&
        prof.id === DEFAULT_SERVER_PROFILE_ID &&
        normalizeServerUrl(prof.url || '').toLowerCase() === LEGACY_DEFAULT_SERVER_URL
      ) {
        migrated = true;
        return {
          ...prof,
          url: DEFAULT_SERVER_URL,
          name:
            !prof.name || prof.name === `默认服务端 (${LEGACY_DEFAULT_SERVER_HOST})`
              ? DEFAULT_SERVER_NAME
              : prof.name,
        };
      }
      return prof;
    });
    const resolved: EngineSettings = {
      mode: p.mode === 'hybrid' || p.mode === 'remote' || p.mode === 'offline' ? p.mode : fallback.mode,
      activeServerId: typeof p.activeServerId === 'string' ? p.activeServerId : null,
      useWasmAccelInRemote: Boolean(p.useWasmAccelInRemote),
      profiles,
    };
    if (migrated) {
      saveEngineSettings(resolved);
    }
    return resolved;
  } catch {
    return fallback;
  }
}

export function saveEngineSettings(next: EngineSettings): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch { /* ignore */ }
}

export function normalizeServerUrl(raw: string): string {
  let u = raw.trim().replace(/\/+$/, '');
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) {
    const hostOnly = u.split('/')[0].split(':')[0].toLowerCase();
    const isPrivateOrLegacyHttp =
      hostOnly === LEGACY_DEFAULT_SERVER_HOST ||
      /^(localhost|127\.|10\.|192\.168\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(u);
    u = (isPrivateOrLegacyHttp ? 'http://' : 'https://') + u;
  }
  return u;
}

/**
 * Parses a QR / pasted connection string in any of 3 formats:
 *   1. `tymp://pair?url=https://...&token=...&name=...`
 *   2. JSON `{"url":"...","token":"...","name":"..."}`
 *   3. Bare URL `http://154.8.155.71:27865` or `https://host:27865`
 */
export function parsePairingString(raw: string): { name?: string; url: string; token?: string } | null {
  const s = raw.trim();
  if (!s) return null;
  if (s.startsWith('{')) {
    try {
      const j = JSON.parse(s) as { url?: string; token?: string; name?: string };
      if (j.url) {
        return { url: normalizeServerUrl(j.url), token: j.token?.trim(), name: j.name?.trim() };
      }
    } catch {
      return null;
    }
  }
  if (/^tymp:\/\/pair/i.test(s)) {
    try {
      const u = new URL(s.replace(/^tymp:/i, 'https:'));
      const target = u.searchParams.get('url') || '';
      if (!target) return null;
      return {
        url: normalizeServerUrl(target),
        token: u.searchParams.get('token')?.trim() || undefined,
        name: u.searchParams.get('name')?.trim() || undefined,
      };
    } catch {
      return null;
    }
  }
  return { url: normalizeServerUrl(s) };
}

export async function saveProfileToken(profileId: string, token: string): Promise<void> {
  if (!token) await secureRemove(`srv_tok_${profileId}`);
  else await secureSet(`srv_tok_${profileId}`, token);
}

export async function getProfileToken(profileId: string | null): Promise<string> {
  if (!profileId) return '';
  return (await secureGet(`srv_tok_${profileId}`)) ?? '';
}

export async function deleteProfileToken(profileId: string): Promise<void> {
  await secureRemove(`srv_tok_${profileId}`);
}

export async function pingServer(baseUrl: string, token = ''): Promise<PingResult> {
  const norm = normalizeServerUrl(baseUrl);
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), 5000) : null;
  try {
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${norm}/api/v1/ping`, {
      method: 'GET',
      headers,
      credentials: norm ? 'omit' : 'include',
      signal: ctrl?.signal,
    });
    const latencyMs = Math.max(1, Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0));
    if (!res.ok) {
      return { ok: false, latencyMs, authEnabled: false, authenticated: false, error: `HTTP ${res.status}` };
    }
    const data = (await res.json()) as {
      ok?: boolean;
      authEnabled?: boolean;
      authenticated?: boolean;
      accountsEnabled?: boolean;
      allowRegister?: boolean;
      username?: string;
      role?: string;
      aiAccess?: boolean;
      version?: string;
      capabilities?: PingResult['capabilities'];
    };
    return {
      ok: Boolean(data.ok),
      latencyMs,
      authEnabled: Boolean(data.authEnabled),
      authenticated: Boolean(data.authenticated),
      accountsEnabled: data.accountsEnabled,
      allowRegister: data.allowRegister,
      username: data.username,
      role: data.role,
      aiAccess: data.aiAccess,
      version: data.version,
      capabilities: data.capabilities,
    };
  } catch (e) {
    const latencyMs = Math.max(1, Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0));
    return {
      ok: false,
      latencyMs,
      authEnabled: false,
      authenticated: false,
      error: e instanceof Error ? e.message : String(e),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function exchangePasswordForToken(
  baseUrl: string,
  secret: string,
  rememberMe = true
): Promise<{ token: string; expiresAt: string; rememberMe?: boolean; username?: string; role?: string; aiAccess?: boolean }> {
  const norm = normalizeServerUrl(baseUrl);
  const res = await fetch(`${norm}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret, mode: 'token', rememberMe }),
  });
  const j = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    token?: string;
    expiresAt?: string;
    rememberMe?: boolean;
    username?: string;
    role?: string;
    aiAccess?: boolean;
    error?: string;
  };
  if (!res.ok || !j.token) {
    throw new Error(j.error || `登录失败 (HTTP ${res.status})`);
  }
  return {
    token: j.token,
    expiresAt: j.expiresAt || '',
    rememberMe: typeof j.rememberMe === 'boolean' ? j.rememberMe : rememberMe,
    username: j.username,
    role: j.role,
    aiAccess: j.aiAccess,
  };
}

export async function loginAccountForToken(
  baseUrl: string,
  username: string,
  password: string,
  rememberMe = true
): Promise<{ token: string; expiresAt: string; rememberMe?: boolean; username: string; role?: string; aiAccess: boolean }> {
  const norm = normalizeServerUrl(baseUrl);
  const res = await fetch(`${norm}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: username.trim(), password, mode: 'token', rememberMe }),
  });
  const j = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    token?: string;
    expiresAt?: string;
    rememberMe?: boolean;
    username?: string;
    role?: string;
    aiAccess?: boolean;
    error?: string;
  };
  if (!res.ok || !j.token) {
    throw new Error(j.error || `账号登录失败 (HTTP ${res.status})`);
  }
  return {
    token: j.token,
    expiresAt: j.expiresAt || '',
    rememberMe: typeof j.rememberMe === 'boolean' ? j.rememberMe : rememberMe,
    username: j.username || username.trim().toLowerCase(),
    role: j.role,
    aiAccess: Boolean(j.aiAccess),
  };
}

export async function registerAccountForToken(
  baseUrl: string,
  username: string,
  password: string,
  inviteCode = '',
  rememberMe = true
): Promise<{ token: string; expiresAt: string; rememberMe?: boolean; username: string; role?: string; aiAccess: boolean }> {
  const norm = normalizeServerUrl(baseUrl);
  const res = await fetch(`${norm}/api/v1/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: username.trim(),
      password,
      inviteCode: inviteCode.trim() || undefined,
      mode: 'token',
      rememberMe,
    }),
  });
  const j = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    token?: string;
    expiresAt?: string;
    rememberMe?: boolean;
    username?: string;
    role?: string;
    aiAccess?: boolean;
    error?: string;
  };
  if (!res.ok || !j.token) {
    throw new Error(j.error || `注册失败 (HTTP ${res.status})`);
  }
  return {
    token: j.token,
    expiresAt: j.expiresAt || '',
    rememberMe: typeof j.rememberMe === 'boolean' ? j.rememberMe : rememberMe,
    username: j.username || username.trim().toLowerCase(),
    role: j.role,
    aiAccess: Boolean(j.aiAccess),
  };
}
