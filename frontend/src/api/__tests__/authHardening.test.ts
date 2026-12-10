import { afterEach, describe, expect, it, vi } from 'vitest';
import { HybridSyncBackend } from '../hybridSyncBackend';
import { LocalWasmBackend } from '../localWasmBackend';
import { RemoteDirectBackend, type UnauthorizedEvent } from '../remoteDirectBackend';
import {
  clearAllSavedCredentials,
  clearSavedCredential,
  isRememberPasswordEnabled,
  loadSavedCredential,
  saveCredential,
  setRememberPasswordEnabled,
} from '../savedCredentials';
import { buildSyncScopeKey, localWorkspace } from '../../storage/opfsStore';

function installMemoryStorage() {
  const map = new Map<string, string>();
  const storage = {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => {
      map.delete(k);
    },
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
  };
  vi.stubGlobal('localStorage', storage);
  return map;
}

describe('Auth hardening: encrypted remember-password & 401 fake-login auto-logout', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('encrypts saved credentials per server URL via Capacitor TympSecureStorage and isolates hosts', async () => {
    installMemoryStorage();
    const nativeVault = new Map<string, string>();
    vi.stubGlobal('window', {
      Capacitor: {
        isNativePlatform: () => true,
        Plugins: {
          TympSecureStorage: {
            set: async ({ key, value }: { key: string; value: string }) => {
              nativeVault.set(key, value);
            },
            get: async ({ key }: { key: string }) => ({ value: nativeVault.get(key) ?? null }),
            remove: async ({ key }: { key: string }) => {
              nativeVault.delete(key);
            },
          },
        },
      },
    });

    expect(isRememberPasswordEnabled()).toBe(false);
    setRememberPasswordEnabled(true);
    expect(isRememberPasswordEnabled()).toBe(true);

    const ok = await saveCredential('http://154.8.155.71:27865', 'alice', 'SuperSecret#123');
    expect(ok).toBe(true);

    // Same server returns exact credential; different server returns null (host isolation!)
    expect(await loadSavedCredential('http://154.8.155.71:27865/')).toEqual({
      username: 'alice',
      password: 'SuperSecret#123',
    });
    expect(await loadSavedCredential('https://other-node.example.com')).toBeNull();

    // Clearing removes only that host's encrypted entry
    await clearSavedCredential('http://154.8.155.71:27865');
    expect(await loadSavedCredential('http://154.8.155.71:27865')).toBeNull();

    // Clear all removes remaining entries
    await saveCredential('http://154.8.155.71:27865', 'alice', 'pw1');
    await saveCredential('https://other-node.example.com', 'bob', 'pw2');
    await clearAllSavedCredentials();
    expect(await loadSavedCredential('http://154.8.155.71:27865')).toBeNull();
    expect(await loadSavedCredential('https://other-node.example.com')).toBeNull();
  });

  it('fires onUnauthorized on non-login 401 with exact target metadata and ignores login/register 401', async () => {
    const events: UnauthorizedEvent[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/v1/auth/login') || url.includes('/api/v1/auth/register')) {
        return new Response(JSON.stringify({ error: '用户名或密码错误' }), { status: 401 });
      }
      return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const backend = new RemoteDirectBackend(
      async () => ({
        profileId: 'srv-a',
        baseUrl: 'http://154.8.155.71:27865',
        bearerToken: 'expired-tok-xyz',
        useWasmAccel: false,
      }),
      undefined,
      (ev) => events.push(ev)
    );

    // Wrong password during login/register MUST NOT fire session-expired onUnauthorized
    await expect(backend.loginAccount('alice', 'wrong')).rejects.toThrow();
    await expect(backend.registerAccount('alice', 'wrong')).rejects.toThrow();
    expect(events).toHaveLength(0);

    // Expired token on normal API call MUST fire onUnauthorized with exact profileId & bearerToken
    await expect(backend.listFiles('')).rejects.toThrow();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      profileId: 'srv-a',
      baseUrl: 'http://154.8.155.71:27865',
      bearerToken: 'expired-tok-xyz',
      path: '/api/v1/files?dir=',
    });
  });

  it('stops WebSocket retry loop immediately when ws-ticket returns 401', async () => {
    vi.useFakeTimers();
    const events: UnauthorizedEvent[] = [];
    let ticketCalls = 0;
    const fetchMock = vi.fn(async () => {
      ticketCalls++;
      return new Response(JSON.stringify({ error: 'session expired' }), { status: 401 });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    });

    const backend = new RemoteDirectBackend(
      async () => ({
        profileId: 'srv-ws',
        baseUrl: 'http://154.8.155.71:27865',
        bearerToken: 'dead-ws-token',
        useWasmAccel: false,
      }),
      undefined,
      (ev) => events.push(ev)
    );

    const unsub = backend.subscribeEvents({});
    await vi.advanceTimersByTimeAsync(200);
    expect(ticketCalls).toBe(1);
    expect(events).toHaveLength(1);

    // Advance 30s — must NOT retry endlessly on 401!
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ticketCalls).toBe(1);
    unsub();
    vi.useRealTimers();
  });

  it('HybridSyncBackend aborts flushOutbox immediately on 401 while keeping queued local edits intact', async () => {
    const events: UnauthorizedEvent[] = [];
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);

    const profileId = `srv-h-${Date.now()}`;
    const scope = buildSyncScopeKey(profileId, 'http://154.8.155.71:27865', undefined, 'alice');
    const scoreTxt = 'Title by A\n{ |4/4 |=C |vb120 }||\n>4||1 2 3 4\n}||\n';
    const w = await localWorkspace.writeFile('song.tymp', scoreTxt, 'edit', true, scope);
    await localWorkspace.enqueueOutbox(
      { path: 'song.tymp', op: 'save', content: scoreTxt, localSha256: w.sha256, baseSha256: 'base0', reason: 'save' },
      scope
    );

    const remote = new RemoteDirectBackend(
      async () => ({
        profileId,
        baseUrl: 'http://154.8.155.71:27865',
        bearerToken: 'dead-hybrid-tok',
        useWasmAccel: true,
        username: 'alice',
      }),
      undefined,
      (ev) => events.push(ev)
    );
    const hybrid = new HybridSyncBackend(new LocalWasmBackend(), remote);
    const res = await hybrid.flushOutbox();

    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(res.pushed).toBe(0);
    expect(res.errors[0]).toContain('过期');
    // Unsynced local edit MUST stay queued in outbox (zero data loss!)
    const remaining = await localWorkspace.getOutbox(scope);
    expect(remaining.some((x) => x.path === 'song.tymp')).toBe(true);
    await localWorkspace.removeOutbox('song.tymp', scope);
  });
});
