/**
 * Android APK & Web OTA automatic update checker & release resolver.
 * Default strategy: official self-hosted HTTPS domain primary (https://xingxu-fz.fun/api/v1/releases/latest),
 * with emergency direct-IP fallback (http://154.8.155.71:27865) on DNS issues,
 * then silently falling back to Gitee (fan-yixu/tymp-studio) and GitHub (fanmm01/tymp-studio).
 */
import pkg from '../../package.json';
import {
  getNativeAppInfo,
  isCapacitorNative,
  nativeFetchReleaseText,
  nativeGetActiveBundleInfo,
} from './mobileBridge';
import { desktopFetchReleaseText } from './desktopUpdaterBridge';

export const APP_BUNDLE_VERSION: string = (pkg as { version?: string }).version || '1.7.5';

export type UpdateSourcePolicy =
  | 'server-first'
  | 'server-only'
  | 'gitee-first'
  | 'gitee-only'
  | 'github-only';
export type ResolvedUpdateSource = 'server' | 'gitee' | 'github';

export interface UpdatePreferences {
  sourcePolicy: UpdateSourcePolicy;
  autoCheckOnLaunch: boolean;
  preferIncrementalUpdate: boolean;
  allowBackgroundDownload: boolean;
  skippedVersion: string | null;
  lastCheckedAt: number;
  policyVersion?: number;
}

export interface ReleaseAssetInfo {
  name: string;
  downloadUrl: string;
  size: number | null;
  sha256?: string | null;
}

export interface WebBundleUpdateInfo {
  version: string;
  url: string;
  sha256: string;
  size: number | null;
  minNativeVersionCode: number;
}

export interface ApkDeltaUpdateInfo {
  fromVersionCode: number;
  fromVersion: string;
  fromSha256: string;
  name: string;
  url: string;
  patchSha256: string;
  patchSize: number | null;
  targetSha256: string;
  targetSize: number | null;
}

export interface WebBundleDeltaUpdateInfo {
  fromVersion: string;
  toVersion: string;
  name: string;
  url: string;
  sha256: string;
  size: number | null;
  minNativeVersionCode: number;
}

export interface UpdateCheckResult {
  status: 'update-available' | 'up-to-date' | 'no-release' | 'error';
  currentVersion: string;
  currentVersionCode: number | null;
  installedApkSha256?: string | null;
  latestVersion: string | null;
  releaseTag: string | null;
  releaseName: string | null;
  releaseNotes: string;
  publishedAt: string | null;
  source: ResolvedUpdateSource;
  fallbackUsed: boolean;
  apkUrl: string | null;
  apkName: string | null;
  apkSize: number | null;
  expectedSha256: string | null;
  apkDelta?: ApkDeltaUpdateInfo | null;
  windowsUrl?: string | null;
  windowsName?: string | null;
  windowsSize?: number | null;
  windowsKind?: 'installer' | 'portable-zip' | null;
  windowsExpectedSha256?: string | null;
  webBundle?: WebBundleUpdateInfo | null;
  webBundleDelta?: WebBundleDeltaUpdateInfo | null;
  releasePageUrl: string;
  errorMessage: string | null;
  checkedAt: number;
}

const PREFS_KEY = 'tymp_apk_update_prefs_v1';
const CURRENT_POLICY_VERSION = 2;
export const AUTO_CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000; // 12 hours

export const DEFAULT_UPDATE_SERVER_URL = 'https://xingxu-fz.fun';
export const DEFAULT_UPDATE_SERVER_FALLBACK_URL = 'http://154.8.155.71:27865';
export const GITEE_OWNER = 'fan-yixu';
export const GITEE_REPO_CANDIDATES = ['tymp-studio', 'tymp-studio.git'] as const;
export const GITHUB_OWNER = 'fanmm01';
export const GITHUB_REPO = 'tymp-studio';

const DEFAULT_PREFS: UpdatePreferences = {
  sourcePolicy: 'server-first',
  autoCheckOnLaunch: true,
  preferIncrementalUpdate: true,
  allowBackgroundDownload: true,
  skippedVersion: null,
  lastCheckedAt: 0,
  policyVersion: CURRENT_POLICY_VERSION,
};

function parseStoredPolicy(raw: unknown, policyVersion: unknown): UpdateSourcePolicy {
  const ver = typeof policyVersion === 'number' ? policyVersion : 1;
  // Migrate legacy untouched default ('gitee-first' saved before v2) to 'server-first'.
  if (ver < CURRENT_POLICY_VERSION && raw === 'gitee-first') {
    return 'server-first';
  }
  if (
    raw === 'server-first' ||
    raw === 'server-only' ||
    raw === 'gitee-first' ||
    raw === 'gitee-only' ||
    raw === 'github-only'
  ) {
    return raw;
  }
  return 'server-first';
}

export function loadUpdatePrefs(): UpdatePreferences {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(PREFS_KEY) : null;
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw) as Partial<UpdatePreferences>;
    const policy = parseStoredPolicy(parsed.sourcePolicy, parsed.policyVersion);
    return {
      sourcePolicy: policy,
      autoCheckOnLaunch: parsed.autoCheckOnLaunch !== false,
      preferIncrementalUpdate: parsed.preferIncrementalUpdate !== false,
      allowBackgroundDownload: parsed.allowBackgroundDownload !== false,
      skippedVersion: typeof parsed.skippedVersion === 'string' && parsed.skippedVersion.trim() ? parsed.skippedVersion.trim() : null,
      lastCheckedAt: typeof parsed.lastCheckedAt === 'number' && Number.isFinite(parsed.lastCheckedAt) ? parsed.lastCheckedAt : 0,
      policyVersion: CURRENT_POLICY_VERSION,
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function saveUpdatePrefs(patch: Partial<UpdatePreferences>): UpdatePreferences {
  const next: UpdatePreferences = {
    ...loadUpdatePrefs(),
    ...patch,
    policyVersion: CURRENT_POLICY_VERSION,
  };
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(PREFS_KEY, JSON.stringify(next));
    }
  } catch {
    // ignore storage quota errors
  }
  return next;
}

export function shouldAutoCheckNow(prefs: UpdatePreferences = loadUpdatePrefs(), now = Date.now()): boolean {
  if (!prefs.autoCheckOnLaunch) return false;
  if (prefs.lastCheckedAt <= 0) return true;
  return now - prefs.lastCheckedAt >= AUTO_CHECK_INTERVAL_MS;
}

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  revision: number;
  prerelease: string[];
}

export function normalizeVersionTag(raw: string): string {
  return raw.trim().replace(/^[vV]+/, '');
}

export function parseSemver(raw: string): ParsedSemver | null {
  const clean = normalizeVersionTag(raw).split('+')[0];
  if (!clean) return null;
  // Support standard semver (1.4.2, 1.4.2-beta.1), 4-part numeric versions (1.4.1.1),
  // as well as compact suffix (0.7.2b1).
  const m = clean.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?(?:[-.]?([0-9A-Za-z.-]+))?$/);
  if (!m) return null;
  const major = Number.parseInt(m[1], 10);
  const minor = m[2] ? Number.parseInt(m[2], 10) : 0;
  const patch = m[3] ? Number.parseInt(m[3], 10) : 0;
  const revision = m[4] ? Number.parseInt(m[4], 10) : 0;
  if (
    !Number.isFinite(major) ||
    !Number.isFinite(minor) ||
    !Number.isFinite(patch) ||
    !Number.isFinite(revision)
  ) {
    return null;
  }
  const preRaw = m[5] ? m[5].replace(/^\./, '') : '';
  const prerelease = preRaw ? preRaw.split('.').filter(Boolean) : [];
  return { major, minor, patch, revision, prerelease };
}

/**
 * Returns >0 if a > b, <0 if a < b, 0 if equal.
 */
export function compareSemver(aRaw: string, bRaw: string): number {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a && !b) return normalizeVersionTag(aRaw).localeCompare(normalizeVersionTag(bRaw));
  if (!a) return -1;
  if (!b) return 1;
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.revision !== b.revision) return a.revision - b.revision;

  // Release (no prerelease) > prerelease (e.g. 1.3.3 > 1.3.3-beta.1)
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;

  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const diff = Number.parseInt(ai, 10) - Number.parseInt(bi, 10);
      if (diff !== 0) return diff;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else {
      const cmp = ai.localeCompare(bi);
      if (cmp !== 0) return cmp;
    }
  }
  return 0;
}

export function isNewerVersion(remoteTag: string, currentVersion: string): boolean {
  return compareSemver(remoteTag, currentVersion) > 0;
}

export function isSafeReleaseDownloadUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:') {
      return Boolean(parsed.hostname);
    }
    return (
      parsed.protocol === 'http:' &&
      parsed.hostname === '154.8.155.71' &&
      parsed.port === '27865' &&
      parsed.pathname.startsWith('/api/v1/releases/')
    );
  } catch {
    return false;
  }
}

export function pickPreferredApkAsset(assets: ReleaseAssetInfo[]): ReleaseAssetInfo | null {
  const apks = assets.filter((a) => /\.apk$/i.test(a.name) && isSafeReleaseDownloadUrl(a.downloadUrl));
  if (apks.length === 0) return null;
  const score = (name: string): number => {
    const n = name.toLowerCase();
    let s = 0;
    if (n.includes('release')) s += 40;
    if (n.includes('tymp-studio')) s += 20;
    if (n.includes('android')) s += 15;
    if (n.includes('signed')) s += 10;
    if (n.includes('debug') || n.includes('unsigned')) s -= 50;
    return s;
  };
  return [...apks].sort((a, b) => score(b.name) - score(a.name))[0];
}

export interface PreferredWindowsAsset {
  asset: ReleaseAssetInfo;
  kind: 'installer' | 'portable-zip';
}

/**
 * Picks the best Windows desktop update package from a Release asset list:
 * 1. Dedicated Windows Setup installer (.exe) such as `tymp-studio-vX.Y.Z-windows-amd64-setup.exe`
 * 2. Portable Windows desktop archive (.zip) such as `tymp-studio-vX.Y.Z-windows-amd64.zip`
 * Strictly ignores headless/web server binaries (`tymp-server.exe`, `tymp-studio-server.exe`).
 */
export function pickPreferredWindowsAsset(assets: ReleaseAssetInfo[]): PreferredWindowsAsset | null {
  const candidates: Array<{ asset: ReleaseAssetInfo; kind: 'installer' | 'portable-zip'; score: number }> = [];
  for (const a of assets) {
    if (!isSafeReleaseDownloadUrl(a.downloadUrl)) continue;
    const n = a.name.toLowerCase();
    if (n.includes('tymp-server') || n.includes('studio-server')) continue;
    if (/\.exe$/i.test(n) && (n.includes('setup') || n.includes('installer') || n.includes('windows'))) {
      let score = 100;
      if (n.includes('setup') || n.includes('installer')) score += 40;
      if (n.includes('amd64') || n.includes('x64') || n.includes('win64')) score += 20;
      if (n.includes('tymp-studio')) score += 15;
      candidates.push({ asset: a, kind: 'installer', score });
    } else if (/\.zip$/i.test(n) && (n.includes('windows') || n.includes('win64') || n.includes('win-')) && !n.includes('web')) {
      let score = 50;
      if (n.includes('amd64') || n.includes('x64')) score += 15;
      if (n.includes('tymp-studio')) score += 10;
      candidates.push({ asset: a, kind: 'portable-zip', score });
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score);
  return { asset: candidates[0].asset, kind: candidates[0].kind };
}

export function extractSha256FromText(text: string, targetFileName?: string | null): string | null {
  if (!text) return null;
  const lines = text.split(/\r?\n/);
  if (targetFileName) {
    const lowerTarget = targetFileName.toLowerCase();
    for (const line of lines) {
      if (line.toLowerCase().includes(lowerTarget)) {
        const m = line.match(/\b([0-9a-fA-F]{64})\b/);
        if (m) return m[1].toLowerCase();
      }
    }
  }
  const labeled = text.match(/sha-?256\s*[:：=\s`]+([0-9a-fA-F]{64})\b/i);
  if (labeled) return labeled[1].toLowerCase();
  const trimmed = text.trim();
  const bare = trimmed.match(/^([0-9a-fA-F]{64})(?:\s+\S+)?$/);
  if (bare) return bare[1].toLowerCase();
  return null;
}

export interface HttpTextResponse {
  status: number;
  text: string;
}

export type FetchTextFn = (url: string) => Promise<HttpTextResponse>;

async function defaultFetchText(url: string): Promise<HttpTextResponse> {
  const nativeRes = await nativeFetchReleaseText(url);
  if (nativeRes) {
    return { status: nativeRes.status, text: nativeRes.text };
  }
  const desktopRes = await desktopFetchReleaseText(url);
  if (desktopRes) {
    return { status: desktopRes.status, text: desktopRes.text };
  }
  const ctrl = new AbortController();
  const timer = globalThis.setTimeout(() => ctrl.abort(), 10_000);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json, text/plain;q=0.9' },
      signal: ctrl.signal,
    });
    const text = await res.text();
    return { status: res.status, text };
  } finally {
    globalThis.clearTimeout(timer);
  }
}

interface RawReleaseRecord {
  tag_name?: string;
  name?: string;
  body?: string;
  html_url?: string;
  created_at?: string;
  published_at?: string;
  prerelease?: boolean;
  draft?: boolean;
  webBundle?: {
    version?: string;
    name?: string;
    url?: string;
    sha256?: string;
    size?: number;
    minNativeVersionCode?: number;
  };
  apkDeltas?: Array<{
    fromVersionCode?: number;
    fromVersion?: string;
    fromSha256?: string;
    name?: string;
    url?: string;
    patchSha256?: string;
    patchSize?: number;
    targetSha256?: string;
    targetSize?: number;
  }>;
  webBundleDeltas?: Array<{
    fromVersion?: string;
    toVersion?: string;
    name?: string;
    url?: string;
    sha256?: string;
    size?: number;
    minNativeVersionCode?: number;
  }>;
  assets?: Array<{
    name?: string;
    browser_download_url?: string;
    size?: number;
    sha256?: string;
  }>;
}

interface ParsedSourceRelease {
  source: ResolvedUpdateSource;
  tag: string;
  version: string;
  name: string;
  body: string;
  publishedAt: string | null;
  releasePageUrl: string;
  assets: ReleaseAssetInfo[];
  webBundle?: WebBundleUpdateInfo | null;
  apkDeltas?: ApkDeltaUpdateInfo[];
  webBundleDeltas?: WebBundleDeltaUpdateInfo[];
}

function resolveMaybeRelativeUrl(rawUrl: string, baseUrl?: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (baseUrl) {
    const cleanBase = baseUrl.replace(/\/+$/, '');
    if (trimmed.startsWith('/')) {
      return `${cleanBase}${trimmed}`;
    }
    // Keep asset downloads aligned with the origin that served /api/v1/releases/latest:
    // - Primary HTTPS domain upgrades any legacy IP release asset URL to https://xingxu-fz.fun
    // - Emergency IP fallback rewrites domain release asset URLs onto the IP origin
    try {
      const parsed = new URL(trimmed);
      if (
        cleanBase === DEFAULT_UPDATE_SERVER_URL &&
        parsed.hostname === '154.8.155.71' &&
        parsed.pathname.startsWith('/api/v1/releases/')
      ) {
        return `${cleanBase}${parsed.pathname}${parsed.search}`;
      }
      if (
        cleanBase === DEFAULT_UPDATE_SERVER_FALLBACK_URL &&
        parsed.hostname.toLowerCase() === 'xingxu-fz.fun' &&
        parsed.pathname.startsWith('/api/v1/releases/')
      ) {
        return `${cleanBase}${parsed.pathname}${parsed.search}`;
      }
    } catch {
      // fall through
    }
  }
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return trimmed;
}

function normalizeAssets(rawAssets: RawReleaseRecord['assets'], baseUrl?: string): ReleaseAssetInfo[] {
  if (!Array.isArray(rawAssets)) return [];
  const out: ReleaseAssetInfo[] = [];
  for (const a of rawAssets) {
    const name = typeof a?.name === 'string' ? a.name.trim() : '';
    const rawDownloadUrl = typeof a?.browser_download_url === 'string' ? a.browser_download_url.trim() : '';
    const downloadUrl = resolveMaybeRelativeUrl(rawDownloadUrl, baseUrl);
    if (!name || !downloadUrl) continue;
    const rawSha = typeof a?.sha256 === 'string' ? a.sha256.trim().toLowerCase() : '';
    out.push({
      name,
      downloadUrl,
      size: typeof a?.size === 'number' && Number.isFinite(a.size) ? a.size : null,
      sha256: /^[0-9a-f]{64}$/.test(rawSha) ? rawSha : null,
    });
  }
  return out;
}

function buildServerReleaseCandidates(customServerUrls?: string[]): string[] {
  if (customServerUrls && customServerUrls.length > 0) {
    return customServerUrls.map((u) => u.trim().replace(/\/+$/, '')).filter(Boolean);
  }
  // Primary: official ICP-filed HTTPS domain; fallback: legacy direct IP on DNS disruption.
  return [DEFAULT_UPDATE_SERVER_URL, DEFAULT_UPDATE_SERVER_FALLBACK_URL];
}

async function fetchLatestFromServer(
  fetchText: FetchTextFn,
  customServerUrls?: string[]
): Promise<{
  release: ParsedSourceRelease | null;
  noRelease: boolean;
  error: string | null;
}> {
  let lastError: string | null = null;
  let sawNoRelease = false;

  for (const base of buildServerReleaseCandidates(customServerUrls)) {
    const latestUrl = `${base}/api/v1/releases/latest`;
    try {
      const res = await fetchText(latestUrl);
      if (res.status === 200) {
        const rec = JSON.parse(res.text) as RawReleaseRecord;
        if (rec && !rec.draft && typeof rec.tag_name === 'string' && rec.tag_name.trim()) {
          const tag = rec.tag_name.trim();
          const giteeTagUrl = `https://gitee.com/${GITEE_OWNER}/${GITEE_REPO_CANDIDATES[0]}/releases/tag/${encodeURIComponent(tag)}`;
          const fallbackHtmlUrl = base.startsWith('https://') ? `${base}/` : giteeTagUrl;
          const rawHtmlUrl = typeof rec.html_url === 'string' ? rec.html_url.trim() : '';
          const htmlUrl = rawHtmlUrl && isSafeReleaseDownloadUrl(rawHtmlUrl) ? rawHtmlUrl : fallbackHtmlUrl;
          let parsedWebBundle: WebBundleUpdateInfo | null = null;
          if (rec.webBundle && typeof rec.webBundle.url === 'string' && typeof rec.webBundle.sha256 === 'string') {
            const wbUrl = resolveMaybeRelativeUrl(rec.webBundle.url, base);
            const wbSha = rec.webBundle.sha256.trim().toLowerCase();
            if (isSafeReleaseDownloadUrl(wbUrl) && /^[0-9a-f]{64}$/.test(wbSha)) {
              parsedWebBundle = {
                version: normalizeVersionTag(rec.webBundle.version || tag),
                url: wbUrl,
                sha256: wbSha,
                size: typeof rec.webBundle.size === 'number' && Number.isFinite(rec.webBundle.size) ? rec.webBundle.size : null,
                minNativeVersionCode: typeof rec.webBundle.minNativeVersionCode === 'number' ? rec.webBundle.minNativeVersionCode : 0,
              };
            }
          }
          const parsedApkDeltas: ApkDeltaUpdateInfo[] = [];
          if (Array.isArray(rec.apkDeltas)) {
            for (const d of rec.apkDeltas) {
              const dUrl = typeof d?.url === 'string' ? resolveMaybeRelativeUrl(d.url, base) : '';
              const fromSha = typeof d?.fromSha256 === 'string' ? d.fromSha256.trim().toLowerCase() : '';
              const patchSha = typeof d?.patchSha256 === 'string' ? d.patchSha256.trim().toLowerCase() : '';
              const targetSha = typeof d?.targetSha256 === 'string' ? d.targetSha256.trim().toLowerCase() : '';
              if (
                isSafeReleaseDownloadUrl(dUrl) &&
                /^[0-9a-f]{64}$/.test(fromSha) &&
                /^[0-9a-f]{64}$/.test(patchSha) &&
                /^[0-9a-f]{64}$/.test(targetSha)
              ) {
                parsedApkDeltas.push({
                  fromVersionCode: typeof d.fromVersionCode === 'number' ? d.fromVersionCode : 0,
                  fromVersion: normalizeVersionTag(d.fromVersion || ''),
                  fromSha256: fromSha,
                  name: typeof d.name === 'string' && d.name.trim() ? d.name.trim() : dUrl.split('/').pop() || 'update.apkdelta',
                  url: dUrl,
                  patchSha256: patchSha,
                  patchSize: typeof d.patchSize === 'number' && Number.isFinite(d.patchSize) ? d.patchSize : null,
                  targetSha256: targetSha,
                  targetSize: typeof d.targetSize === 'number' && Number.isFinite(d.targetSize) ? d.targetSize : null,
                });
              }
            }
          }
          const parsedWebDeltas: WebBundleDeltaUpdateInfo[] = [];
          if (Array.isArray(rec.webBundleDeltas)) {
            for (const d of rec.webBundleDeltas) {
              const dUrl = typeof d?.url === 'string' ? resolveMaybeRelativeUrl(d.url, base) : '';
              const dSha = typeof d?.sha256 === 'string' ? d.sha256.trim().toLowerCase() : '';
              const fromVer = normalizeVersionTag(d?.fromVersion || '');
              if (isSafeReleaseDownloadUrl(dUrl) && /^[0-9a-f]{64}$/.test(dSha) && fromVer) {
                parsedWebDeltas.push({
                  fromVersion: fromVer,
                  toVersion: normalizeVersionTag(d.toVersion || tag),
                  name: typeof d.name === 'string' && d.name.trim() ? d.name.trim() : dUrl.split('/').pop() || 'web-ota-delta.zip',
                  url: dUrl,
                  sha256: dSha,
                  size: typeof d.size === 'number' && Number.isFinite(d.size) ? d.size : null,
                  minNativeVersionCode: typeof d.minNativeVersionCode === 'number' ? d.minNativeVersionCode : 0,
                });
              }
            }
          }
          return {
            release: {
              source: 'server',
              tag,
              version: normalizeVersionTag(tag),
              name: (rec.name || tag).trim(),
              body: typeof rec.body === 'string' ? rec.body : '',
              publishedAt: rec.published_at || rec.created_at || null,
              releasePageUrl: htmlUrl,
              assets: normalizeAssets(rec.assets, base),
              webBundle: parsedWebBundle,
              apkDeltas: parsedApkDeltas,
              webBundleDeltas: parsedWebDeltas,
            },
            noRelease: false,
            error: null,
          };
        }
        sawNoRelease = true;
        continue;
      }
      if (res.status === 404) {
        sawNoRelease = true;
        lastError = `官方服务器 (${base}) 暂无已分发 Release (HTTP 404)`;
        continue;
      }
      lastError = `官方服务器 (${base}) 返回 HTTP ${res.status}`;
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
    }
  }

  return { release: null, noRelease: sawNoRelease, error: lastError };
}

async function fetchLatestFromGitee(fetchText: FetchTextFn): Promise<{
  release: ParsedSourceRelease | null;
  noRelease: boolean;
  error: string | null;
}> {
  let lastError: string | null = null;
  let sawEmptyRepo = false;

  for (const repo of GITEE_REPO_CANDIDATES) {
    const encodedRepo = encodeURIComponent(repo);
    const latestUrl = `https://gitee.com/api/v5/repos/${GITEE_OWNER}/${encodedRepo}/releases/latest`;
    try {
      const res = await fetchText(latestUrl);
      if (res.status === 200) {
        const data = JSON.parse(res.text) as RawReleaseRecord | RawReleaseRecord[];
        const rec = Array.isArray(data) ? data[0] : data;
        if (rec && typeof rec.tag_name === 'string' && rec.tag_name.trim()) {
          const tag = rec.tag_name.trim();
          return {
            release: {
              source: 'gitee',
              tag,
              version: normalizeVersionTag(tag),
              name: (rec.name || tag).trim(),
              body: typeof rec.body === 'string' ? rec.body : '',
              publishedAt: rec.created_at || rec.published_at || null,
              releasePageUrl: `https://gitee.com/${GITEE_OWNER}/${repo}/releases/tag/${encodeURIComponent(tag)}`,
              assets: normalizeAssets(rec.assets),
            },
            noRelease: false,
            error: null,
          };
        }
        sawEmptyRepo = true;
        continue;
      }
      if (res.status === 404) {
        lastError = `Gitee 仓库 (${GITEE_OWNER}/${repo}) 暂无公开 Release 或未公开 (HTTP 404)`;
        continue;
      }
      lastError = `Gitee API 返回 HTTP ${res.status}`;
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
    }
  }

  return { release: null, noRelease: sawEmptyRepo, error: lastError };
}

async function fetchLatestFromGitHub(fetchText: FetchTextFn): Promise<{
  release: ParsedSourceRelease | null;
  noRelease: boolean;
  error: string | null;
}> {
  const latestUrl = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;
  try {
    const res = await fetchText(latestUrl);
    if (res.status === 200) {
      const rec = JSON.parse(res.text) as RawReleaseRecord;
      if (rec && !rec.draft && typeof rec.tag_name === 'string' && rec.tag_name.trim()) {
        const tag = rec.tag_name.trim();
        return {
          release: {
            source: 'github',
            tag,
            version: normalizeVersionTag(tag),
            name: (rec.name || tag).trim(),
            body: typeof rec.body === 'string' ? rec.body : '',
            publishedAt: rec.published_at || rec.created_at || null,
            releasePageUrl:
              typeof rec.html_url === 'string' && /^https:\/\//i.test(rec.html_url)
                ? rec.html_url
                : `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/tag/${encodeURIComponent(tag)}`,
            assets: normalizeAssets(rec.assets),
          },
          noRelease: false,
          error: null,
        };
      }
      return { release: null, noRelease: true, error: null };
    }
    if (res.status === 404) {
      return { release: null, noRelease: true, error: null };
    }
    if (res.status === 403) {
      return { release: null, noRelease: false, error: 'GitHub API 匿名请求频率受限 (HTTP 403)' };
    }
    return { release: null, noRelease: false, error: `GitHub API 返回 HTTP ${res.status}` };
  } catch (e) {
    return { release: null, noRelease: false, error: e instanceof Error ? e.message : String(e) };
  }
}

async function resolveExpectedSha256(
  release: ParsedSourceRelease,
  apkAsset: ReleaseAssetInfo | null,
  fetchText: FetchTextFn
): Promise<string | null> {
  if (apkAsset?.sha256 && /^[0-9a-f]{64}$/i.test(apkAsset.sha256)) {
    return apkAsset.sha256.toLowerCase();
  }
  const fromBody = extractSha256FromText(release.body, apkAsset?.name);
  if (fromBody) return fromBody;
  if (!apkAsset) return null;

  const exactShaAsset = release.assets.find(
    (a) =>
      a.name.toLowerCase() === `${apkAsset.name.toLowerCase()}.sha256` ||
      a.name.toLowerCase() === `${apkAsset.name.toLowerCase()}.sha256.txt`
  );
  const generalShaAsset = release.assets.find((a) => /sha256/i.test(a.name) && /\.txt$|\.sha256$/i.test(a.name));
  const shaAsset = exactShaAsset || generalShaAsset;
  if (!shaAsset || !isSafeReleaseDownloadUrl(shaAsset.downloadUrl)) return null;

  try {
    const res = await fetchText(shaAsset.downloadUrl);
    if (res.status >= 200 && res.status < 300) {
      return extractSha256FromText(res.text, apkAsset.name);
    }
  } catch {
    // Best-effort checksum lookup; download still validates ZIP/APK magic bytes
  }
  return null;
}

export async function checkForAppUpdate(opts?: {
  policy?: UpdateSourcePolicy;
  currentVersion?: string;
  currentVersionCode?: number | null;
  installedApkSha256?: string | null;
  fetchText?: FetchTextFn;
  recordTimestamp?: boolean;
  serverBaseUrls?: string[];
}): Promise<UpdateCheckResult> {
  const checkedAt = Date.now();
  const prefs = loadUpdatePrefs();
  const policy = opts?.policy ?? prefs.sourcePolicy;
  const fetchText = opts?.fetchText ?? defaultFetchText;

  let currentVersion = opts?.currentVersion ?? APP_BUNDLE_VERSION;
  let currentVersionCode = opts?.currentVersionCode ?? null;
  let installedApkSha256 = opts?.installedApkSha256 ?? null;
  if (!opts?.currentVersion || !installedApkSha256) {
    const [nativeInfo, otaInfo] = await Promise.all([
      getNativeAppInfo().catch(() => null),
      nativeGetActiveBundleInfo().catch(() => null),
    ]);
    if (nativeInfo) {
      if (currentVersionCode === null) currentVersionCode = nativeInfo.versionCode;
      if (!installedApkSha256 && nativeInfo.installedApkSha256 && /^[0-9a-f]{64}$/i.test(nativeInfo.installedApkSha256)) {
        installedApkSha256 = nativeInfo.installedApkSha256.toLowerCase();
      }
      if (!opts?.currentVersion && nativeInfo.versionName && compareSemver(nativeInfo.versionName, currentVersion) > 0) {
        currentVersion = nativeInfo.versionName;
      }
    }
    if (!opts?.currentVersion && otaInfo?.isOtaActive && otaInfo.activeVersion && compareSemver(otaInfo.activeVersion, currentVersion) > 0) {
      currentVersion = otaInfo.activeVersion;
    }
  }

  let resolved: ParsedSourceRelease | null = null;
  let fallbackUsed = false;
  let lastSource: ResolvedUpdateSource =
    policy === 'github-only'
      ? 'github'
      : policy === 'gitee-first' || policy === 'gitee-only'
        ? 'gitee'
        : 'server';
  let noRelease = false;
  let errMsg: string | null = null;

  if (policy === 'server-first' || policy === 'server-only') {
    const srv = await fetchLatestFromServer(fetchText, opts?.serverBaseUrls);
    if (srv.release) {
      resolved = srv.release;
      lastSource = 'server';
    } else if (policy === 'server-first') {
      // Silent fallback chain: Official Server -> Gitee -> GitHub
      const gitee = await fetchLatestFromGitee(fetchText);
      if (gitee.release) {
        resolved = gitee.release;
        lastSource = 'gitee';
        fallbackUsed = true;
      } else {
        const gh = await fetchLatestFromGitHub(fetchText);
        if (gh.release) {
          resolved = gh.release;
          lastSource = 'github';
          fallbackUsed = true;
        } else {
          lastSource = 'server';
          noRelease = srv.noRelease || gitee.noRelease || gh.noRelease;
          errMsg =
            [srv.error, gitee.error, gh.error].filter(Boolean).join('；') || '暂未找到可用发行版';
        }
      }
    } else {
      lastSource = 'server';
      noRelease = srv.noRelease;
      errMsg = srv.error;
    }
  } else if (policy === 'github-only') {
    const gh = await fetchLatestFromGitHub(fetchText);
    resolved = gh.release;
    noRelease = gh.noRelease;
    errMsg = gh.error;
    lastSource = 'github';
  } else {
    const gitee = await fetchLatestFromGitee(fetchText);
    if (gitee.release) {
      resolved = gitee.release;
      lastSource = 'gitee';
    } else if (policy === 'gitee-first') {
      // Silent fallback to GitHub when Gitee is unreachable, private/404, or has no releases yet
      const gh = await fetchLatestFromGitHub(fetchText);
      if (gh.release) {
        resolved = gh.release;
        lastSource = 'github';
        fallbackUsed = true;
      } else {
        lastSource = 'gitee';
        noRelease = gitee.noRelease || gh.noRelease;
        errMsg = gh.noRelease
          ? null
          : [gitee.error, gh.error].filter(Boolean).join('；') || '暂未找到可用发行版';
      }
    } else {
      lastSource = 'gitee';
      noRelease = gitee.noRelease;
      errMsg = gitee.error;
    }
  }

  if (opts?.recordTimestamp !== false) {
    saveUpdatePrefs({ lastCheckedAt: checkedAt });
  }

  const defaultReleasePage =
    lastSource === 'github'
      ? `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases`
      : lastSource === 'server' && DEFAULT_UPDATE_SERVER_URL.startsWith('https://')
        ? `${DEFAULT_UPDATE_SERVER_URL}/`
        : `https://gitee.com/${GITEE_OWNER}/${GITEE_REPO_CANDIDATES[0]}/releases`;

  if (!resolved) {
    return {
      status: noRelease && !errMsg ? 'no-release' : 'error',
      currentVersion,
      currentVersionCode,
      latestVersion: null,
      releaseTag: null,
      releaseName: null,
      releaseNotes: '',
      publishedAt: null,
      source: lastSource,
      fallbackUsed,
      apkUrl: null,
      apkName: null,
      apkSize: null,
      expectedSha256: null,
      windowsUrl: null,
      windowsName: null,
      windowsSize: null,
      windowsKind: null,
      windowsExpectedSha256: null,
      releasePageUrl: defaultReleasePage,
      errorMessage:
        errMsg ||
        (noRelease
          ? '仓库尚未发布正式 Release（请在 Gitee 或 GitHub 创建含 APK 附件的 Release）'
          : '无法连接到更新源，请检查网络'),
      checkedAt,
    };
  }

  const newer = isNewerVersion(resolved.version, currentVersion);
  const apkAsset = pickPreferredApkAsset(resolved.assets);
  const winPicked = pickPreferredWindowsAsset(resolved.assets);
  const [expectedSha256, windowsExpectedSha256] = newer
    ? await Promise.all([
        resolveExpectedSha256(resolved, apkAsset, fetchText),
        resolveExpectedSha256(resolved, winPicked?.asset ?? null, fetchText),
      ])
    : [null, null];

  let webBundle: WebBundleUpdateInfo | null = resolved.webBundle ?? null;
  if (!webBundle && newer) {
    const otaAsset = resolved.assets.find((a) => /web-ota\.zip$/i.test(a.name));
    if (otaAsset && isSafeReleaseDownloadUrl(otaAsset.downloadUrl)) {
      const otaSha = otaAsset.sha256 || (await resolveExpectedSha256(resolved, otaAsset, fetchText));
      if (otaSha && /^[0-9a-f]{64}$/.test(otaSha)) {
        webBundle = {
          version: resolved.version,
          url: otaAsset.downloadUrl,
          sha256: otaSha,
          size: otaAsset.size,
          minNativeVersionCode: 0,
        };
      }
    }
  }

  // Match an eligible APK binary delta strictly by installed base APK SHA-256 (and versionCode when present)
  let matchedApkDelta: ApkDeltaUpdateInfo | null = null;
  if (newer && installedApkSha256 && Array.isArray(resolved.apkDeltas) && resolved.apkDeltas.length > 0) {
    const found = resolved.apkDeltas.find((d) => {
      if (d.fromSha256 !== installedApkSha256) return false;
      if (d.fromVersionCode > 0 && currentVersionCode !== null && d.fromVersionCode !== currentVersionCode) {
        return false;
      }
      if (apkAsset?.size && d.patchSize && d.patchSize >= apkAsset.size) {
        return false;
      }
      return true;
    });
    if (found) matchedApkDelta = found;
  }

  // Match an eligible incremental Web OTA delta by current active web version
  let matchedWebDelta: WebBundleDeltaUpdateInfo | null = null;
  if (newer && Array.isArray(resolved.webBundleDeltas) && resolved.webBundleDeltas.length > 0) {
    const curNorm = normalizeVersionTag(currentVersion);
    const found = resolved.webBundleDeltas.find((d) => {
      if (normalizeVersionTag(d.fromVersion) !== curNorm) return false;
      if (d.minNativeVersionCode > 0 && currentVersionCode !== null && currentVersionCode < d.minNativeVersionCode) {
        return false;
      }
      if (webBundle?.size && d.size && d.size >= webBundle.size) {
        return false;
      }
      return true;
    });
    if (found) matchedWebDelta = found;
  }

  return {
    status: newer ? 'update-available' : 'up-to-date',
    currentVersion,
    currentVersionCode,
    installedApkSha256,
    latestVersion: resolved.version,
    releaseTag: resolved.tag,
    releaseName: resolved.name,
    releaseNotes: resolved.body,
    publishedAt: resolved.publishedAt,
    source: resolved.source,
    fallbackUsed,
    apkUrl: apkAsset?.downloadUrl ?? null,
    apkName: apkAsset?.name ?? null,
    apkSize: apkAsset?.size ?? null,
    expectedSha256,
    apkDelta: matchedApkDelta,
    windowsUrl: winPicked?.asset.downloadUrl ?? null,
    windowsName: winPicked?.asset.name ?? null,
    windowsSize: winPicked?.asset.size ?? null,
    windowsKind: winPicked?.kind ?? null,
    windowsExpectedSha256,
    webBundle,
    webBundleDelta: matchedWebDelta,
    releasePageUrl: resolved.releasePageUrl,
    errorMessage: null,
    checkedAt,
  };
}

export function formatBytesCompact(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
