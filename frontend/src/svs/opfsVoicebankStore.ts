/**
 * Client-side browser OPFS voicebank storage & WAV LRU cache for Web / PWA / iOS.
 * Voicebanks live strictly inside the user's local browser Origin Private File System
 * (`tymp-svs/voicebanks/<id>/` and `tymp-svs/cache/`) — zero remote server upload or admin gate.
 */
import { unzipSync } from 'fflate';
import type { SvsVoicebankInfo } from '../api/types';
import {
  curatedSvsPresets,
  MAX_ZIP_EXTRACT_BYTES,
  MAX_ZIP_FILES,
  parseSimpleYaml,
  sanitizeVoicebankId,
} from './hanziPinyin';

export const WEB_MAX_CACHE_BYTES = 256 * 1024 * 1024; // 256 MiB

export interface WebVoicebankMeta {
  id: string;
  name: string;
  languages: string[];
  homepage?: string;
  license?: string;
  attribution?: string;
  description?: string;
  installedAt: string;
}

export interface WebInspectedVoicebank {
  rootRel: string;
  acousticRel: string;
  vocoderRel: string;
  durRel: string;
  pitchRel: string;
  varianceRel: string;
  phonemesRel: string;
  languagesRel: string;
  dictRels: string[];
  embRels: string[];
  sampleRate: number;
  hopSize: number;
  acousticMelBase: 'e' | '10';
  vocoderMelBase: 'e' | '10';
  maxDepth: number;
  ready: boolean;
  sizeBytes: number;
  missingReason: string;
}

function isNonAcousticOnnx(relLow: string): boolean {
  for (const kw of ['vocoder', 'hifigan', 'nsf', 'dur', 'pitch', 'variance', 'linguistic', 'f0', 'spk']) {
    if (relLow.includes(kw)) return true;
  }
  return false;
}

async function getOpfsRoot(): Promise<FileSystemDirectoryHandle | null> {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return null;
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle('tymp-svs', { create: true });
  } catch {
    return null;
  }
}

async function getSubDir(
  parent: FileSystemDirectoryHandle,
  segments: string[],
  create: boolean
): Promise<FileSystemDirectoryHandle | null> {
  let cur = parent;
  for (const seg of segments) {
    if (!seg) continue;
    try {
      cur = await cur.getDirectoryHandle(seg, { create });
    } catch {
      return null;
    }
  }
  return cur;
}

async function writeOpfsFile(base: FileSystemDirectoryHandle, relPath: string, data: Uint8Array): Promise<void> {
  const parts = relPath.split('/').filter(Boolean);
  if (parts.length === 0) return;
  const fileName = parts.pop()!;
  const dir = await getSubDir(base, parts, true);
  if (!dir) throw new Error(`无法创建 OPFS 目录: ${relPath}`);
  const fh = await dir.getFileHandle(fileName, { create: true });
  const ws = await fh.createWritable();
  try {
    await ws.write(new Uint8Array(data));
  } finally {
    await ws.close();
  }
}

export async function readOpfsBytes(base: FileSystemDirectoryHandle, relPath: string): Promise<Uint8Array | null> {
  const parts = relPath.split('/').filter(Boolean);
  if (parts.length === 0) return null;
  const fileName = parts.pop()!;
  const dir = await getSubDir(base, parts, false);
  if (!dir) return null;
  try {
    const fh = await dir.getFileHandle(fileName, { create: false });
    const f = await fh.getFile();
    return new Uint8Array(await f.arrayBuffer());
  } catch {
    return null;
  }
}

async function readOpfsText(base: FileSystemDirectoryHandle, relPath: string): Promise<string> {
  const b = await readOpfsBytes(base, relPath);
  if (!b) return '';
  return new TextDecoder('utf-8').decode(b);
}

interface WalkEntry {
  rel: string;
  size: number;
}

async function walkOpfsDir(dir: FileSystemDirectoryHandle, prefix = '', out: WalkEntry[] = []): Promise<WalkEntry[]> {
  const entries = (dir as unknown as { entries?: () => AsyncIterable<[string, FileSystemHandle]> }).entries?.();
  if (!entries) return out;
  const items: Array<[string, FileSystemHandle]> = [];
  for await (const pair of entries) {
    items.push(pair);
  }
  items.sort((a, b) => a[0].localeCompare(b[0]));
  for (const [name, handle] of items) {
    const rel = prefix ? `${prefix}/${name}` : name;
    if (handle.kind === 'directory') {
      await walkOpfsDir(handle as FileSystemDirectoryHandle, rel, out);
    } else {
      try {
        const f = await (handle as FileSystemFileHandle).getFile();
        out.push({ rel, size: f.size });
      } catch {
        out.push({ rel, size: 0 });
      }
    }
  }
  return out;
}

function parentRel(rel: string): string {
  const idx = rel.lastIndexOf('/');
  return idx >= 0 ? rel.slice(0, idx) : '';
}

function joinRel(base: string, sub: string): string {
  const cleanSub = sub.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  return base ? `${base}/${cleanSub}` : cleanSub;
}

export async function inspectOpfsVoicebank(vbDir: FileSystemDirectoryHandle): Promise<WebInspectedVoicebank> {
  const files = await walkOpfsDir(vbDir);
  const byRel = new Map<string, number>();
  let totalSize = 0;
  for (const f of files) {
    byRel.set(f.rel, f.size);
    totalSize += f.size;
  }

  // Locate acoustic root dsconfig.yaml
  let rootRel = '';
  const cfgs = files.filter((f) => f.rel.toLowerCase().endsWith('dsconfig.yaml'));
  let rootCfg: Record<string, string | number | boolean | string[]> = {};
  for (const c of cfgs) {
    const parsed = parseSimpleYaml(await readOpfsText(vbDir, c.rel));
    if (parsed.acoustic) {
      rootRel = parentRel(c.rel);
      rootCfg = parsed;
      break;
    }
  }
  if (!Object.keys(rootCfg).length) {
    const dsmain = cfgs.find((c) => c.rel.toLowerCase().includes('dsmain'));
    const pick = dsmain ?? cfgs[0];
    if (pick) {
      rootRel = parentRel(pick.rel);
      rootCfg = parseSimpleYaml(await readOpfsText(vbDir, pick.rel));
    }
  }

  const acName = String(rootCfg.acoustic || 'acoustic.onnx').trim();
  const acDirect = joinRel(rootRel, acName);
  let acousticRel = byRel.has(acDirect) ? acDirect : '';
  if (!acousticRel) {
    acousticRel =
      files.find((f) => f.rel.toLowerCase().endsWith('.onnx') && f.rel.toLowerCase().includes('acoustic') && !isNonAcousticOnnx(f.rel.toLowerCase()))?.rel ??
      files.find((f) => f.rel.toLowerCase().endsWith('.onnx') && !isNonAcousticOnnx(f.rel.toLowerCase()))?.rel ??
      '';
  }

  let vocoderRel = '';
  let vocMelBase = '';
  for (const f of files) {
    if (f.rel.toLowerCase().endsWith('vocoder.yaml')) {
      const vcfg = parseSimpleYaml(await readOpfsText(vbDir, f.rel));
      const mb = String(vcfg.mel_base || '').trim().toLowerCase();
      if (mb === 'e' || mb === '10') vocMelBase = mb;
      const mrel = String(vcfg.model || '').trim();
      if (mrel) {
        const cand = joinRel(parentRel(f.rel), mrel);
        if (byRel.has(cand)) {
          vocoderRel = cand;
          break;
        }
      }
    }
  }
  if (!vocoderRel) {
    vocoderRel =
      files.find((f) => {
        const low = f.rel.toLowerCase();
        return low.endsWith('.onnx') && (low.includes('vocoder') || low.includes('hifigan') || low.includes('nsf'));
      })?.rel ?? '';
  }

  const findAuxOnnx = (keywords: string[]): string =>
    files.find((f) => {
      const low = f.rel.toLowerCase();
      if (!low.endsWith('.onnx')) return false;
      if (f.rel === acousticRel || f.rel === vocoderRel) return false;
      return keywords.some((kw) => low.includes(kw));
    })?.rel ?? '';
  const durRel = findAuxOnnx(['dur.onnx', 'dsdur', '/dur', '_dur']);
  const pitchRel = findAuxOnnx(['pitch.onnx', 'dspitch', '/pitch', '_pitch']);
  const varianceRel = findAuxOnnx(['variance.onnx', 'dsvariance', '/variance', '_variance']);

  const phCfg = String(rootCfg.phonemes || '').trim();
  const phCands = [
    phCfg ? joinRel(rootRel, phCfg) : '',
    joinRel(rootRel, 'phonemes.json'),
    joinRel(rootRel, 'phonemes.txt'),
    'phonemes.json',
    'phonemes.txt',
  ].filter(Boolean);
  let phonemesRel = phCands.find((c) => byRel.has(c)) ?? '';
  if (!phonemesRel) {
    phonemesRel = files.find((f) => /(?:^|\/)phonemes\.(?:json|txt)$/i.test(f.rel))?.rel ?? '';
  }

  const langCfg = String(rootCfg.languages || '').trim();
  const langCands = [
    langCfg ? joinRel(rootRel, langCfg) : '',
    joinRel(rootRel, 'languages.json'),
    'languages.json',
  ].filter(Boolean);
  let languagesRel = langCands.find((c) => byRel.has(c)) ?? '';
  if (!languagesRel) {
    languagesRel = files.find((f) => /languages.*\.json$/i.test(f.rel))?.rel ?? '';
  }

  const dictRels = files
    .map((f) => f.rel)
    .filter((rel) => {
      const low = rel.toLowerCase();
      return (
        ((low.endsWith('.yaml') || low.endsWith('.yml')) && low.includes('dsdict')) ||
        (low.endsWith('.txt') && (low.includes('dict') || low.includes('dictionary')))
      );
    });
  const embRels = files.map((f) => f.rel).filter((rel) => rel.toLowerCase().endsWith('.emb'));

  const sampleRate = Number(rootCfg.sample_rate) || 44100;
  const hopSize = Number(rootCfg.hop_size) || 512;
  const rawAcBase = String(rootCfg.mel_base || 'e').trim().toLowerCase();
  const acousticMelBase: 'e' | '10' = rawAcBase === '10' ? '10' : 'e';
  const finalVocBase: 'e' | '10' = vocMelBase === '10' ? '10' : vocMelBase === 'e' ? 'e' : acousticMelBase;
  const maxDepth = Number(rootCfg.max_depth) || 1.0;

  const ready = Boolean(acousticRel && vocoderRel);
  const missingReason = ready
    ? ''
    : !acousticRel && !vocoderRel
      ? '缺少 acoustic.onnx 与 vocoder ONNX 模型'
      : !acousticRel
        ? '缺少 acoustic.onnx 声学模型'
        : '缺少 NSF-HiFiGAN vocoder ONNX 模型';

  return {
    rootRel,
    acousticRel,
    vocoderRel,
    durRel,
    pitchRel,
    varianceRel,
    phonemesRel,
    languagesRel,
    dictRels,
    embRels,
    sampleRate,
    hopSize,
    acousticMelBase,
    vocoderMelBase: finalVocBase,
    maxDepth,
    ready,
    sizeBytes: totalSize,
    missingReason,
  };
}

async function parseCharacterNameOpfs(vbDir: FileSystemDirectoryHandle): Promise<string> {
  const files = await walkOpfsDir(vbDir);
  const chFile = files.find((f) => /(?:^|\/)character\.txt$/i.test(f.rel));
  if (!chFile) return '';
  const txt = await readOpfsText(vbDir, chFile.rel);
  for (const line of txt.split(/\r?\n/)) {
    const t = line.trim();
    if (t.toLowerCase().startsWith('name=')) {
      const v = t.slice(5).trim();
      if (v) return v;
    }
  }
  return '';
}

export async function isOpfsSvsSupported(): Promise<boolean> {
  const root = await getOpfsRoot();
  return root !== null;
}

export async function getOpfsFreeStorageBytes(): Promise<number | undefined> {
  try {
    const est = await navigator.storage?.estimate?.();
    if (est && typeof est.quota === 'number' && typeof est.usage === 'number') {
      return Math.max(0, est.quota - est.usage);
    }
  } catch {
    /* ignore */
  }
  return undefined;
}

export async function listOpfsVoicebanks(): Promise<SvsVoicebankInfo[]> {
  const presets = curatedSvsPresets();
  const byId = new Map<string, SvsVoicebankInfo>();
  for (const p of presets) byId.set(p.id, { ...p });

  const root = await getOpfsRoot();
  if (!root) return Array.from(byId.values());
  const vbRoot = await getSubDir(root, ['voicebanks'], true);
  if (!vbRoot) return Array.from(byId.values());

  const entries = (vbRoot as unknown as { entries?: () => AsyncIterable<[string, FileSystemHandle]> }).entries?.();
  if (entries) {
    for await (const [id, handle] of entries) {
      if (handle.kind !== 'directory' || id.startsWith('.')) continue;
      const dir = handle as FileSystemDirectoryHandle;
      const ins = await inspectOpfsVoicebank(dir);
      let meta: Partial<WebVoicebankMeta> = {};
      try {
        const mt = await readOpfsText(dir, '.tymp-vb.json');
        if (mt) meta = JSON.parse(mt) as Partial<WebVoicebankMeta>;
      } catch {
        /* ignore */
      }
      const existing = byId.get(id);
      if (existing) {
        existing.installed = true;
        existing.ready = ins.ready;
        existing.installDir = `opfs://tymp-svs/voicebanks/${id}`;
        existing.sizeBytes = ins.sizeBytes;
        existing.installedAt = meta.installedAt || '';
        existing.missingReason = ins.missingReason || undefined;
      } else {
        const name = (meta.name || '').trim() || (await parseCharacterNameOpfs(dir)) || id;
        byId.set(id, {
          id,
          name,
          languages: meta.languages && meta.languages.length > 0 ? meta.languages : ['mandarin'],
          homepage: meta.homepage,
          license: meta.license || '用户本地导入的 OpenUtau DiffSinger 声库（浏览器 OPFS 本地存储）',
          attribution: meta.attribution || `Vocals: ${name} (DiffSinger)`,
          description: meta.description,
          preset: false,
          installed: true,
          ready: ins.ready,
          installDir: `opfs://tymp-svs/voicebanks/${id}`,
          installedAt: meta.installedAt || '',
          sizeBytes: ins.sizeBytes,
          missingReason: ins.missingReason || undefined,
        });
      }
    }
  }

  return Array.from(byId.values()).sort((a, b) => {
    if (a.preset !== b.preset) return a.preset ? -1 : 1;
    if (a.installed !== b.installed) return a.installed ? -1 : 1;
    return a.id.localeCompare(b.id);
  });
}

export async function extractZipBytesToOpfs(
  zipBytes: Uint8Array,
  vbId: string,
  metaSeed: Partial<WebVoicebankMeta>,
  onProgress?: (pct: number, msg: string) => void
): Promise<SvsVoicebankInfo> {
  if (
    zipBytes.length < 22 ||
    zipBytes[0] !== 0x50 ||
    zipBytes[1] !== 0x4b ||
    (zipBytes[2] !== 3 && zipBytes[2] !== 5)
  ) {
    throw new Error('所选文件不是有效的 .zip 声库压缩包');
  }
  const root = await getOpfsRoot();
  if (!root) {
    throw new Error('当前浏览器不支持 OPFS 本地文件存储，无法在浏览器内保存大体积声库；请使用 Android APK 或桌面端。');
  }
  const vbRoot = await getSubDir(root, ['voicebanks'], true);
  if (!vbRoot) throw new Error('无法初始化浏览器本地声库目录');

  onProgress?.(85, '正在校验并解压声库至浏览器本地存储 (OPFS)…');
  const unzipped = unzipSync(zipBytes);
  const names = Object.keys(unzipped);
  if (names.length > MAX_ZIP_FILES) {
    throw new Error(`声库压缩包内文件过多（>${MAX_ZIP_FILES}）`);
  }
  let totalBytes = 0;
  for (const rawName of names) {
    const clean = rawName.replace(/\\/g, '/');
    if (!clean || clean.startsWith('/') || clean.includes('..')) {
      throw new Error(`检测到非法压缩包路径（zip-slip 防护拦截）: ${rawName}`);
    }
    totalBytes += unzipped[rawName].byteLength;
    if (totalBytes > MAX_ZIP_EXTRACT_BYTES) {
      throw new Error('声库解压体积超过 1.6 GiB 安全上限');
    }
  }

  // Recreate target directory cleanly
  try {
    await vbRoot.removeEntry(vbId, { recursive: true });
  } catch {
    /* ignore if absent */
  }
  const dstDir = await vbRoot.getDirectoryHandle(vbId, { create: true });

  let written = 0;
  for (const rawName of names) {
    const clean = rawName.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!clean || clean.endsWith('/')) continue;
    await writeOpfsFile(dstDir, clean, unzipped[rawName]);
    written++;
    if (written % 25 === 0 || written === names.length) {
      const pct = 86 + Math.min(13, Math.round((written / Math.max(1, names.length)) * 13));
      onProgress?.(pct, `正在写入本地存储 (${written}/${names.length})…`);
    }
  }

  const parsedChar = await parseCharacterNameOpfs(dstDir);
  const finalName = (metaSeed.name || '').trim() || parsedChar || vbId;
  const meta: WebVoicebankMeta = {
    id: vbId,
    name: finalName,
    languages: metaSeed.languages && metaSeed.languages.length > 0 ? metaSeed.languages : ['mandarin'],
    homepage: metaSeed.homepage,
    license: metaSeed.license || '用户本地导入的 OpenUtau DiffSinger 声库（请遵循原声库许可协议）',
    attribution: metaSeed.attribution || `Vocals: ${finalName} (DiffSinger)`,
    description: metaSeed.description,
    installedAt: new Date().toISOString(),
  };
  await writeOpfsFile(dstDir, '.tymp-vb.json', new TextEncoder().encode(JSON.stringify(meta, null, 2)));

  const list = await listOpfsVoicebanks();
  const found = list.find((v) => v.id === vbId);
  if (!found) throw new Error('声库解压后校验失败');
  return found;
}

export async function getOpfsVoicebankHandle(vbId: string): Promise<FileSystemDirectoryHandle | null> {
  const root = await getOpfsRoot();
  if (!root) return null;
  return await getSubDir(root, ['voicebanks', vbId], false);
}

export async function deleteOpfsVoicebank(id: string): Promise<void> {
  const clean = sanitizeVoicebankId(id);
  if (!clean || id.includes('..') || id.includes('/') || id.includes('\\')) {
    throw new Error('非法声库 ID');
  }
  const root = await getOpfsRoot();
  if (!root) return;
  const vbRoot = await getSubDir(root, ['voicebanks'], false);
  if (vbRoot) {
    try {
      await vbRoot.removeEntry(clean, { recursive: true });
    } catch {
      /* ignore if already gone */
    }
  }
  await clearOpfsCache();
}

export async function getOpfsCacheStats(): Promise<{ count: number; bytes: number; maxBytes: number }> {
  const root = await getOpfsRoot();
  if (!root) return { count: 0, bytes: 0, maxBytes: WEB_MAX_CACHE_BYTES };
  const cdir = await getSubDir(root, ['cache'], true);
  if (!cdir) return { count: 0, bytes: 0, maxBytes: WEB_MAX_CACHE_BYTES };
  const files = await walkOpfsDir(cdir);
  let count = 0;
  let bytes = 0;
  for (const f of files) {
    if (f.rel.endsWith('.wav')) {
      count++;
      bytes += f.size;
    }
  }
  return { count, bytes, maxBytes: WEB_MAX_CACHE_BYTES };
}

export async function readOpfsCachedWav(cacheKey: string): Promise<ArrayBuffer | null> {
  const root = await getOpfsRoot();
  if (!root) return null;
  const cdir = await getSubDir(root, ['cache'], false);
  if (!cdir) return null;
  const bytes = await readOpfsBytes(cdir, `${cacheKey}.wav`);
  if (!bytes || bytes.byteLength <= 44) return null;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export async function writeOpfsCachedWav(cacheKey: string, wav: ArrayBuffer): Promise<void> {
  const root = await getOpfsRoot();
  if (!root) return;
  const cdir = await getSubDir(root, ['cache'], true);
  if (!cdir) return;
  await writeOpfsFile(cdir, `${cacheKey}.wav`, new Uint8Array(wav));
  await pruneOpfsCache(cdir);
}

async function pruneOpfsCache(cdir: FileSystemDirectoryHandle): Promise<void> {
  const entries = (cdir as unknown as { entries?: () => AsyncIterable<[string, FileSystemHandle]> }).entries?.();
  if (!entries) return;
  const items: Array<{ name: string; size: number; mtime: number }> = [];
  let total = 0;
  for await (const [name, h] of entries) {
    if (h.kind !== 'file' || !name.endsWith('.wav')) continue;
    try {
      const f = await (h as FileSystemFileHandle).getFile();
      items.push({ name, size: f.size, mtime: f.lastModified });
      total += f.size;
    } catch {
      /* ignore */
    }
  }
  if (total <= WEB_MAX_CACHE_BYTES) return;
  items.sort((a, b) => a.mtime - b.mtime);
  for (const it of items) {
    if (total <= WEB_MAX_CACHE_BYTES) break;
    try {
      await cdir.removeEntry(it.name);
      total -= it.size;
    } catch {
      /* ignore */
    }
  }
}

export async function clearOpfsCache(): Promise<void> {
  const root = await getOpfsRoot();
  if (!root) return;
  try {
    await root.removeEntry('cache', { recursive: true });
  } catch {
    /* ignore */
  }
}
