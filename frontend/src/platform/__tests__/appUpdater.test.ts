import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AUTO_CHECK_INTERVAL_MS,
  checkForAppUpdate,
  compareSemver,
  extractSha256FromText,
  isNewerVersion,
  loadUpdatePrefs,
  pickPreferredApkAsset,
  saveUpdatePrefs,
  shouldAutoCheckNow,
  type FetchTextFn,
} from '../appUpdater';
import { subscribeApkDownloadProgress } from '../mobileBridge';

function installMemoryLocalStorage() {
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  });
  return store;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('appUpdater (Gitee primary + GitHub silent fallback)', () => {
  it('compares SemVer tags accurately including v-prefix and prereleases', () => {
    expect(isNewerVersion('v1.3.4', '1.3.3')).toBe(true);
    expect(isNewerVersion('1.10.0', '1.9.9')).toBe(true);
    expect(isNewerVersion('v1.3.3', '1.3.3')).toBe(false);
    expect(isNewerVersion('1.3.2', '1.3.3')).toBe(false);
    expect(compareSemver('1.3.4', '1.3.4-beta.1')).toBeGreaterThan(0);
    expect(compareSemver('1.3.4-beta.2', '1.3.4-beta.1')).toBeGreaterThan(0);
    expect(isNewerVersion('0.7.2b1', '0.7.1')).toBe(true);
    // 4-segment numeric versions (e.g. hotfix 1.4.1.1 > 1.4.1, 1.4.2 > 1.4.1.1)
    expect(isNewerVersion('v1.4.1.1', '1.4.1')).toBe(true);
    expect(isNewerVersion('1.4.1.10', '1.4.1.2')).toBe(true);
    expect(isNewerVersion('1.4.2', '1.4.1.1')).toBe(true);
    expect(isNewerVersion('1.4.1', '1.4.1.1')).toBe(false);
    expect(compareSemver('1.4.1.1', '1.4.1.1-rc.1')).toBeGreaterThan(0);
    expect(compareSemver('1.4.1.1-rc.1', '1.4.1')).toBeGreaterThan(0);
  });

  it('prefers signed release APK over debug APK and extracts SHA-256 from body or .sha256 file', () => {
    const picked = pickPreferredApkAsset([
      { name: 'tymp-studio-debug.apk', downloadUrl: 'https://gitee.com/a/debug.apk', size: 1000 },
      { name: 'tymp-studio-android-release.apk', downloadUrl: 'https://gitee.com/a/release.apk', size: 4200000 },
      { name: 'insecure-release.apk', downloadUrl: 'http://evil.example/a.apk', size: 4200000 },
    ]);
    expect(picked?.name).toBe('tymp-studio-android-release.apk');

    const hashA = 'a'.repeat(64);
    const hashB = 'b'.repeat(64);
    expect(extractSha256FromText(`更新说明\n\nSHA-256: ${hashA}\n`)).toBe(hashA);
    expect(
      extractSha256FromText(
        `${hashA}  other.zip\n${hashB}  tymp-studio-android-release.apk\n`,
        'tymp-studio-android-release.apk'
      )
    ).toBe(hashB);
  });

  it('uses Gitee first (including .git repo slug fallback) and resolves .sha256 asset without touching GitHub', async () => {
    installMemoryLocalStorage();
    const expectedHash = '0123456789abcdef'.repeat(4);
    const calledUrls: string[] = [];

    const mockFetch: FetchTextFn = async (url) => {
      calledUrls.push(url);
      if (url.includes('fan-yixu/tymp-studio/releases/latest')) {
        return { status: 404, text: '' };
      }
      if (url.includes('fan-yixu/tymp-studio.git/releases/latest')) {
        return {
          status: 200,
          text: JSON.stringify({
            tag_name: 'v1.4.0',
            name: 'Tymp Studio v1.4.0',
            body: '- 新增自动更新检测',
            created_at: '2026-12-12T10:00:00+08:00',
            assets: [
              {
                name: 'tymp-studio-android-release.apk',
                browser_download_url: 'https://gitee.com/fan-yixu/tymp-studio.git/releases/download/v1.4.0/tymp-studio-android-release.apk',
              },
              {
                name: 'tymp-studio-android-release.apk.sha256',
                browser_download_url: 'https://gitee.com/fan-yixu/tymp-studio.git/releases/download/v1.4.0/tymp-studio-android-release.apk.sha256',
              },
            ],
          }),
        };
      }
      if (url.endsWith('.apk.sha256')) {
        return { status: 200, text: `${expectedHash}  tymp-studio-android-release.apk\n` };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const res = await checkForAppUpdate({
      policy: 'gitee-first',
      currentVersion: '1.3.3',
      fetchText: mockFetch,
    });

    expect(res.status).toBe('update-available');
    expect(res.source).toBe('gitee');
    expect(res.fallbackUsed).toBe(false);
    expect(res.latestVersion).toBe('1.4.0');
    expect(res.expectedSha256).toBe(expectedHash);
    expect(res.releasePageUrl).toBe('https://gitee.com/fan-yixu/tymp-studio.git/releases/tag/v1.4.0');
    expect(calledUrls.some((u) => u.includes('github.com'))).toBe(false);
  });

  it('silently falls back to GitHub when Gitee is unreachable or private (404)', async () => {
    installMemoryLocalStorage();
    const bodyHash = 'f'.repeat(64);
    const mockFetch: FetchTextFn = async (url) => {
      if (url.includes('gitee.com')) {
        return { status: 404, text: '' };
      }
      if (url.includes('api.github.com/repos/fanmm01/tymp-studio/releases/latest')) {
        return {
          status: 200,
          text: JSON.stringify({
            tag_name: 'v1.3.5',
            name: 'v1.3.5',
            html_url: 'https://github.com/fanmm01/tymp-studio/releases/tag/v1.3.5',
            published_at: '2026-12-12T12:00:00Z',
            body: `修复若干问题\nSHA-256: ${bodyHash}`,
            assets: [
              {
                name: 'tymp-studio-android-release.apk',
                browser_download_url: 'https://github.com/fanmm01/tymp-studio/releases/download/v1.3.5/tymp-studio-android-release.apk',
                size: 4145000,
              },
            ],
          }),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const res = await checkForAppUpdate({
      policy: 'gitee-first',
      currentVersion: '1.3.3',
      fetchText: mockFetch,
    });

    expect(res.status).toBe('update-available');
    expect(res.source).toBe('github');
    expect(res.fallbackUsed).toBe(true);
    expect(res.latestVersion).toBe('1.3.5');
    expect(res.apkSize).toBe(4145000);
    expect(res.expectedSha256).toBe(bodyHash);
  });

  it('respects gitee-only policy without touching GitHub and detects up-to-date versions', async () => {
    installMemoryLocalStorage();
    let hitGitHub = false;
    const failGitee: FetchTextFn = async (url) => {
      if (url.includes('github.com')) hitGitHub = true;
      return { status: 404, text: '' };
    };

    const resFail = await checkForAppUpdate({
      policy: 'gitee-only',
      currentVersion: '1.3.3',
      fetchText: failGitee,
    });
    expect(resFail.status).toBe('error');
    expect(resFail.source).toBe('gitee');
    expect(hitGitHub).toBe(false);

    const sameVer: FetchTextFn = async () => ({
      status: 200,
      text: JSON.stringify({ tag_name: 'v1.3.3', name: 'v1.3.3', body: '', assets: [] }),
    });
    const resUpToDate = await checkForAppUpdate({
      policy: 'gitee-first',
      currentVersion: '1.3.3',
      fetchText: sameVer,
    });
    expect(resUpToDate.status).toBe('up-to-date');
  });

  it('persists preferences, enforces 12h auto-check throttle, and safely subscribes to sync native progress listener', () => {
    installMemoryLocalStorage();
    const initial = loadUpdatePrefs();
    expect(initial.sourcePolicy).toBe('gitee-first');
    expect(initial.autoCheckOnLaunch).toBe(true);
    expect(shouldAutoCheckNow(initial, 1000)).toBe(true);

    const updated = saveUpdatePrefs({ lastCheckedAt: 1000, skippedVersion: '1.3.4' });
    expect(shouldAutoCheckNow(updated, 1000 + AUTO_CHECK_INTERVAL_MS - 1)).toBe(false);
    expect(shouldAutoCheckNow(updated, 1000 + AUTO_CHECK_INTERVAL_MS)).toBe(true);
    expect(loadUpdatePrefs().skippedVersion).toBe('1.3.4');

    // Verify synchronous Capacitor 7 native-bridge handle for TympAppUpdater.addListener('downloadProgress')
    const removeFn = vi.fn(async () => {});
    const handlers: Array<(ev: unknown) => void> = [];
    vi.stubGlobal('window', {
      Capacitor: {
        isNativePlatform: () => true,
        Plugins: {
          TympAppUpdater: {
            addListener: (_ev: string, cb: (ev: unknown) => void) => {
              handlers.push(cb);
              return { remove: removeFn };
            },
          },
        },
      },
    });
    const seen: number[] = [];
    const unsub = subscribeApkDownloadProgress((ev) => seen.push(ev.percent));
    handlers[0]?.({ phase: 'downloading', downloaded: 500, total: 1000, percent: 50 });
    unsub();
    expect(seen).toEqual([50]);
    expect(removeFn).toHaveBeenCalledTimes(1);
  });
});
