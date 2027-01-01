import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AUTO_CHECK_INTERVAL_MS,
  checkForAppUpdate,
  compareSemver,
  extractSha256FromText,
  isNewerVersion,
  loadUpdatePrefs,
  pickPreferredApkAsset,
  pickPreferredWindowsAsset,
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

  it('defaults to server-first (https://xingxu-fz.fun), upgrades legacy IP APK URLs to HTTPS & inline SHA-256 without touching Gitee/GitHub', async () => {
    installMemoryLocalStorage();
    const sha = '10c186546ee718720f7d9b87890509a69b39df5dd3b3dbeeb8b0e1cf972dad77';
    const calledUrls: string[] = [];
    const mockFetch: FetchTextFn = async (url) => {
      calledUrls.push(url);
      if (url === 'https://xingxu-fz.fun/api/v1/releases/latest') {
        return {
          status: 200,
          text: JSON.stringify({
            tag_name: 'v1.6.0',
            name: 'Tymp Studio v1.6.0',
            body: '- 域名 HTTPS 正式分发测试',
            published_at: '2026-12-25T12:00:00+08:00',
            assets: [
              {
                name: 'tymp-studio-android-release.apk',
                browser_download_url: '/api/v1/releases/download/tymp-studio-android-release.apk',
                size: 4171317,
                sha256: sha,
              },
            ],
          }),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const res = await checkForAppUpdate({
      currentVersion: '1.5.4',
      fetchText: mockFetch,
    });

    expect(res.status).toBe('update-available');
    expect(res.source).toBe('server');
    expect(res.fallbackUsed).toBe(false);
    expect(res.latestVersion).toBe('1.6.0');
    expect(res.apkUrl).toBe('https://xingxu-fz.fun/api/v1/releases/download/tymp-studio-android-release.apk');
    expect(res.expectedSha256).toBe(sha);
    expect(calledUrls).toEqual(['https://xingxu-fz.fun/api/v1/releases/latest']);

    // Verify legacy IP download URL returned by HTTPS domain endpoint is upgraded onto HTTPS origin
    const resUpgraded = await checkForAppUpdate({
      currentVersion: '1.5.4',
      fetchText: async () => ({
        status: 200,
        text: JSON.stringify({
          tag_name: 'v1.6.0',
          name: 'Tymp Studio v1.6.0',
          html_url: 'https://xingxu-fz.fun/',
          assets: [
            {
              name: 'tymp-studio-android-release.apk',
              browser_download_url: 'http://154.8.155.71:27865/api/v1/releases/download/tymp-studio-android-release.apk',
              sha256: sha,
            },
          ],
        }),
      }),
    });
    expect(resUpgraded.apkUrl).toBe('https://xingxu-fz.fun/api/v1/releases/download/tymp-studio-android-release.apk');
    expect(resUpgraded.releasePageUrl).toBe('https://xingxu-fz.fun/');
  });

  it('falls back server-first -> Gitee -> GitHub cleanly and honors server-only', async () => {
    installMemoryLocalStorage();
    const mockServerDownGiteeOk: FetchTextFn = async (url) => {
      if (url.includes('xingxu-fz.fun') || url.includes('154.8.155.71')) {
        return { status: 503, text: '' };
      }
      if (url.includes('gitee.com/api/v5/repos/fan-yixu/tymp-studio/releases/latest')) {
        return {
          status: 200,
          text: JSON.stringify({
            tag_name: 'v1.4.3',
            name: 'v1.4.3',
            body: '',
            assets: [
              {
                name: 'tymp-studio-android-release.apk',
                browser_download_url: 'https://gitee.com/fan-yixu/tymp-studio/releases/download/v1.4.3/tymp-studio-android-release.apk',
              },
            ],
          }),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };
    const resFallback = await checkForAppUpdate({
      policy: 'server-first',
      currentVersion: '1.4.2',
      fetchText: mockServerDownGiteeOk,
      serverBaseUrls: ['https://xingxu-fz.fun'],
    });
    expect(resFallback.status).toBe('update-available');
    expect(resFallback.source).toBe('gitee');
    expect(resFallback.fallbackUsed).toBe(true);

    let touchedExternal = false;
    const resServerOnly = await checkForAppUpdate({
      policy: 'server-only',
      currentVersion: '1.4.2',
      serverBaseUrls: ['https://xingxu-fz.fun'],
      fetchText: async (url) => {
        if (url.includes('gitee.com') || url.includes('github.com')) touchedExternal = true;
        return { status: 404, text: '' };
      },
    });
    expect(resServerOnly.source).toBe('server');
    expect(resServerOnly.status).toBe('error');
    expect(touchedExternal).toBe(false);
  });

  it('persists preferences, migrates legacy gitee-first default to server-first, enforces 12h auto-check throttle, and safely subscribes to sync native progress listener', () => {
    const mem = installMemoryLocalStorage();
    const initial = loadUpdatePrefs();
    expect(initial.sourcePolicy).toBe('server-first');
    expect(initial.autoCheckOnLaunch).toBe(true);
    expect(shouldAutoCheckNow(initial, 1000)).toBe(true);

    // Legacy v1 stored default ('gitee-first' without policyVersion) auto-migrates to 'server-first'
    mem.set('tymp_apk_update_prefs_v1', JSON.stringify({ sourcePolicy: 'gitee-first', autoCheckOnLaunch: true }));
    expect(loadUpdatePrefs().sourcePolicy).toBe('server-first');
    // Explicit legacy user override ('github-only') is preserved
    mem.set('tymp_apk_update_prefs_v1', JSON.stringify({ sourcePolicy: 'github-only', autoCheckOnLaunch: true }));
    expect(loadUpdatePrefs().sourcePolicy).toBe('github-only');
    mem.delete('tymp_apk_update_prefs_v1');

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

  it('picks Windows Setup .exe installer over portable ZIP, ignores server binaries, and resolves dual APK + Windows SHA-256', async () => {
    const pickedSetup = pickPreferredWindowsAsset([
      { name: 'tymp-server.exe', downloadUrl: 'https://github.com/fanmm01/tymp-studio/releases/download/v1.7.1/tymp-server.exe', size: 10_000_000 },
      { name: 'tymp-studio-server.exe', downloadUrl: 'https://github.com/fanmm01/tymp-studio/releases/download/v1.7.1/tymp-studio-server.exe', size: 11_000_000 },
      { name: 'tymp-studio-v1.7.1-windows-amd64.zip', downloadUrl: 'https://github.com/fanmm01/tymp-studio/releases/download/v1.7.1/tymp-studio-v1.7.1-windows-amd64.zip', size: 25_000_000 },
      { name: 'tymp-studio-v1.7.1-windows-amd64-setup.exe', downloadUrl: 'https://github.com/fanmm01/tymp-studio/releases/download/v1.7.1/tymp-studio-v1.7.1-windows-amd64-setup.exe', size: 22_000_000 },
      { name: 'tymp-studio-1.7.1-release.apk', downloadUrl: 'https://github.com/fanmm01/tymp-studio/releases/download/v1.7.1/tymp-studio-1.7.1-release.apk', size: 41_000_000 },
    ]);
    expect(pickedSetup?.kind).toBe('installer');
    expect(pickedSetup?.asset.name).toBe('tymp-studio-v1.7.1-windows-amd64-setup.exe');

    const pickedZip = pickPreferredWindowsAsset([
      { name: 'tymp-server.exe', downloadUrl: 'https://github.com/fanmm01/tymp-studio/releases/download/v1.7.0/tymp-server.exe', size: 10_000_000 },
      { name: 'tymp-studio-v1.7.0-windows-amd64.zip', downloadUrl: 'https://github.com/fanmm01/tymp-studio/releases/download/v1.7.0/tymp-studio-v1.7.0-windows-amd64.zip', size: 25_000_000 },
    ]);
    expect(pickedZip?.kind).toBe('portable-zip');
    expect(pickedZip?.asset.name).toBe('tymp-studio-v1.7.0-windows-amd64.zip');

    const apkSha = 'a'.repeat(64);
    const winSha = 'b'.repeat(64);
    const res = await checkForAppUpdate({
      policy: 'server-only',
      currentVersion: '1.7.0',
      serverBaseUrls: ['https://xingxu-fz.fun'],
      fetchText: async (url) => {
        if (url === 'https://xingxu-fz.fun/api/v1/releases/latest') {
          return {
            status: 200,
            text: JSON.stringify({
              tag_name: 'v1.7.1',
              name: 'Tymp Studio v1.7.1',
              body: '- Windows 安装包与桌面端自动检查更新',
              assets: [
                {
                  name: 'tymp-studio-1.7.1-release.apk',
                  browser_download_url: '/api/v1/releases/download/tymp-studio-1.7.1-release.apk',
                  size: 41_500_000,
                  sha256: apkSha,
                },
                {
                  name: 'tymp-studio-v1.7.1-windows-amd64-setup.exe',
                  browser_download_url: '/api/v1/releases/download/tymp-studio-v1.7.1-windows-amd64-setup.exe',
                  size: 23_000_000,
                  sha256: winSha,
                },
              ],
            }),
          };
        }
        return { status: 404, text: '' };
      },
    });
    expect(res.status).toBe('update-available');
    expect(res.apkUrl).toBe('https://xingxu-fz.fun/api/v1/releases/download/tymp-studio-1.7.1-release.apk');
    expect(res.expectedSha256).toBe(apkSha);
    expect(res.windowsUrl).toBe('https://xingxu-fz.fun/api/v1/releases/download/tymp-studio-v1.7.1-windows-amd64-setup.exe');
    expect(res.windowsName).toBe('tymp-studio-v1.7.1-windows-amd64-setup.exe');
    expect(res.windowsKind).toBe('installer');
    expect(res.windowsExpectedSha256).toBe(winSha);
  });

  it('matches Android APK binary delta by installed SHA-256 & Web OTA delta by active version, and persists incremental/background prefs', async () => {
    installMemoryLocalStorage();
    const prefs0 = loadUpdatePrefs();
    expect(prefs0.preferIncrementalUpdate).toBe(true);
    expect(prefs0.allowBackgroundDownload).toBe(true);
    const prefs1 = saveUpdatePrefs({ preferIncrementalUpdate: false, allowBackgroundDownload: false });
    expect(prefs1.preferIncrementalUpdate).toBe(false);
    expect(prefs1.allowBackgroundDownload).toBe(false);
    expect(loadUpdatePrefs().preferIncrementalUpdate).toBe(false);
    expect(loadUpdatePrefs().allowBackgroundDownload).toBe(false);

    const baseApkSha = '1'.repeat(64);
    const patchSha = '2'.repeat(64);
    const targetApkSha = '3'.repeat(64);
    const webFullSha = '4'.repeat(64);
    const webDeltaSha = '5'.repeat(64);

    const manifest = {
      tag_name: 'v1.7.5',
      name: 'Tymp Studio v1.7.5',
      body: '- 增量更新与后台下载',
      versionCode: 24,
      assets: [
        {
          name: 'tymp-studio-1.7.5-release.apk',
          browser_download_url: '/api/v1/releases/download/tymp-studio-1.7.5-release.apk',
          size: 41_500_000,
          sha256: targetApkSha,
        },
      ],
      webBundle: {
        version: '1.7.5',
        url: '/api/v1/releases/download/tymp-studio-v1.7.5-web-ota.zip',
        sha256: webFullSha,
        size: 1_650_000,
        minNativeVersionCode: 23,
      },
      apkDeltas: [
        {
          fromVersionCode: 23,
          fromVersion: '1.7.4',
          fromSha256: baseApkSha,
          name: 'tymp-studio-1.7.4-to-1.7.5.apkdelta',
          url: '/api/v1/releases/download/tymp-studio-1.7.4-to-1.7.5.apkdelta',
          patchSha256: patchSha,
          patchSize: 1_700_000,
          targetSha256: targetApkSha,
          targetSize: 41_500_000,
        },
      ],
      webBundleDeltas: [
        {
          fromVersion: '1.7.4',
          toVersion: '1.7.5',
          name: 'tymp-studio-v1.7.4-to-1.7.5-web-ota-delta.zip',
          url: '/api/v1/releases/download/tymp-studio-v1.7.4-to-1.7.5-web-ota-delta.zip',
          sha256: webDeltaSha,
          size: 380_000,
          minNativeVersionCode: 23,
        },
      ],
    };

    // Exact match on installed base APK SHA-256 + version 1.7.4
    const matched = await checkForAppUpdate({
      policy: 'server-only',
      currentVersion: '1.7.4',
      currentVersionCode: 23,
      installedApkSha256: baseApkSha,
      serverBaseUrls: ['https://xingxu-fz.fun'],
      fetchText: async () => ({ status: 200, text: JSON.stringify(manifest) }),
    });
    expect(matched.status).toBe('update-available');
    expect(matched.apkDelta?.url).toBe('https://xingxu-fz.fun/api/v1/releases/download/tymp-studio-1.7.4-to-1.7.5.apkdelta');
    expect(matched.apkDelta?.patchSize).toBe(1_700_000);
    expect(matched.webBundleDelta?.url).toBe('https://xingxu-fz.fun/api/v1/releases/download/tymp-studio-v1.7.4-to-1.7.5-web-ota-delta.zip');
    expect(matched.webBundleDelta?.size).toBe(380_000);

    // Mismatched base APK SHA-256 must NOT return apkDelta (auto-falls back to full APK!)
    const mismatched = await checkForAppUpdate({
      policy: 'server-only',
      currentVersion: '1.7.4',
      currentVersionCode: 23,
      installedApkSha256: 'f'.repeat(64),
      serverBaseUrls: ['https://xingxu-fz.fun'],
      fetchText: async () => ({ status: 200, text: JSON.stringify(manifest) }),
    });
    expect(mismatched.apkDelta).toBeNull();
    expect(mismatched.apkUrl).toBe('https://xingxu-fz.fun/api/v1/releases/download/tymp-studio-1.7.5-release.apk');
  });
});
