import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SERVER_PROFILE_ID,
  DEFAULT_SERVER_URL,
  LEGACY_DEFAULT_SERVER_URL,
  loadEngineSettings,
} from '../api/serverProfiles';
import {
  DEFAULT_UPDATE_SERVER_FALLBACK_URL,
  DEFAULT_UPDATE_SERVER_URL,
  checkForAppUpdate,
} from '../platform/appUpdater';

describe('v1.6.0 Wave 0: domain migration (154.8.155.71 -> https://xingxu-fz.fun)', () => {
  it('migrates legacy srv-default profile from http://154.8.155.71:27865 to https://xingxu-fz.fun automatically', () => {
    const store = new Map<string, string>();
    store.set(
      'tymp_studio_engine_settings_v1',
      JSON.stringify({
        mode: 'hybrid',
        activeServerId: DEFAULT_SERVER_PROFILE_ID,
        useWasmAccelInRemote: true,
        profiles: [
          {
            id: DEFAULT_SERVER_PROFILE_ID,
            name: '默认服务端 (154.8.155.71)',
            url: LEGACY_DEFAULT_SERVER_URL,
            authKind: 'account',
            username: 'alice',
          },
          {
            id: 'srv-custom',
            name: 'Home LAN',
            url: 'http://192.168.1.10:27865',
            authKind: 'bearer',
          },
        ],
      })
    );
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    });
    vi.stubGlobal('window', { location: { protocol: 'https:' } });

    const cfg = loadEngineSettings();
    expect(cfg.profiles[0].url).toBe(DEFAULT_SERVER_URL);
    expect(cfg.profiles[0].name).toBe('默认服务端 (xingxu-fz.fun)');
    expect(cfg.profiles[0].username).toBe('alice');
    expect(cfg.profiles[1].url).toBe('http://192.168.1.10:27865');
    // Verify migrated profile was persisted back to localStorage
    const persisted = JSON.parse(store.get('tymp_studio_engine_settings_v1') || '{}');
    expect(persisted.profiles[0].url).toBe('https://xingxu-fz.fun');
  });

  it('tries https://xingxu-fz.fun first and transparently falls back to legacy IP when DNS fails', async () => {
    const visited: string[] = [];
    const res = await checkForAppUpdate({
      policy: 'server-only',
      currentVersion: '1.5.4',
      fetchText: async (url) => {
        visited.push(url);
        if (url.startsWith(DEFAULT_UPDATE_SERVER_URL)) {
          throw new Error('DNS failed');
        }
        if (url.startsWith(DEFAULT_UPDATE_SERVER_FALLBACK_URL)) {
          return {
            status: 200,
            text: JSON.stringify({
              tag_name: 'v1.6.0',
              name: 'Tymp Studio v1.6.0',
              assets: [
                {
                  name: 'tymp-studio-android-release.apk',
                  browser_download_url: 'https://xingxu-fz.fun/api/v1/releases/download/tymp-studio-android-release.apk',
                  sha256: 'a'.repeat(64),
                },
              ],
            }),
          };
        }
        return { status: 404, text: '' };
      },
    });
    expect(visited).toEqual([
      `${DEFAULT_UPDATE_SERVER_URL}/api/v1/releases/latest`,
      `${DEFAULT_UPDATE_SERVER_FALLBACK_URL}/api/v1/releases/latest`,
    ]);
    expect(res.status).toBe('update-available');
    expect(res.apkUrl).toBe(
      `${DEFAULT_UPDATE_SERVER_FALLBACK_URL}/api/v1/releases/download/tymp-studio-android-release.apk`
    );
  });
});
