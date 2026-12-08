/**
 * Cross-platform local workspace storage for Offline & Hybrid Sync modes.
 * Priority:
 *   1. Capacitor Native Filesystem (`Documents/TympStudio` — real user-accessible files on Android/iOS)
 *   2. Origin Private File System (OPFS)
 *   3. IndexedDB (universal browser fallback)
 *
 * Preserves `.tymp` byte-exact content, `.tympproj.json` sidecar metadata,
 * `.tymp-snapshots/` history (auto-pruned to latest 30 snapshots per file),
 * SHA-256 sync state (`baseSha256`), and `syncOutbox` offline replay queue.
 */
import type { ProjectMeta, SnapshotInfo, WorkspaceEntry } from '../api/types';
import { base64ToBytes, bytesToBase64, isCapacitorNative } from '../platform/mobileBridge';

const MAX_SNAPSHOTS_PER_FILE = 30;
const IDB_NAME = 'tymp-studio-workspace-v1';
const IDB_FILES = 'files';
const IDB_SNAPS = 'snapshots';
const IDB_KV = 'kv';

const STARTER_DEMO_PATH = 'tiantang_78_demo.tymp';
const STARTER_DEMO_CONTENT = [
  '天堂漫游舞 (7/8 拍示例) by Tymp Studio',
  'instruments: PNO',
  '                                                     #timestamp:|||   .   .   .   |   .   .   .   |   .   .   .   |   .   .   .   | . . . . . . |   .   .   .   ',
  '               { |4/4 |=C |vb128 &gt: {a=E2,b=A2,c=D3,d=G3,e=B3,f=E4}}||                                                                |7/8          |4/4            ',
  '                                          chords,eg.C,Am,Bmin7:||C               G               Am              F               Dm            G               ',
  '                                                                ||                                                                                              ',
  '                              /*LV.pitch range of 1st note:*/ >4||1   3   5   3   2   5   7   5   6   3   5   3   4   6   5   3   2 3 4 5 6 5 4 5               ',
  '                                                      /*lyrics*/||轻  风  掠  过  云  端  星  河  慢  慢  点  亮  整  片  夜  空  七拍漫游自由飞翔              ',
  '                                                     #timestamp:|||   .   .   .   |   .   .   .   |   .   .   .   |   .   .   .   | . . . . . . |   .   .   .   ',
  '                                                                ||                                                                                              ',
  '                (Accomponiment#0:PNO<Acoustic Grand Piano; >3  ||1       5       5       2       6       3       4       1       2     6     4 5               ',
  '                                                                ||                                                                                              ',
  '                                                               }||',
  '',
].join('\n');

export interface SyncFileRecord {
  path: string;
  baseSha256: string;
  localSha256: string;
  remoteSha256: string;
  updatedAt: string;
}

export interface SyncOutboxItem {
  id: string;
  path: string;
  content: string;
  baseSha256: string;
  reason: string;
  queuedAt: string;
  meta?: ProjectMeta;
}

interface StoredFile {
  path: string;
  content: string;
  sha256: string;
  size: number;
  modTime: string;
}

interface StoredSnapshot extends SnapshotInfo {
  filePath: string;
  content: string;
}

/** Pure-JS fallback SHA-256 (for non-secure HTTP LAN origins where `crypto.subtle` is absent). */
function sha256Fallback(data: Uint8Array): string {
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;

  const bitLen = data.length * 8;
  const padLen = ((data.length + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(padLen);
  buf.set(data);
  buf[data.length] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000), false);
  dv.setUint32(padLen - 4, bitLen >>> 0, false);

  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((x) => x.toString(16).padStart(8, '0')).join('');
}

export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  try {
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    }
  } catch { /* fallback below */ }
  return sha256Fallback(bytes);
}

export function normalizeRelPath(p: string): string {
  const clean = p.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+/g, '/').trim();
  const segs = clean.split('/').filter((s) => s && s !== '.');
  if (segs.some((s) => s === '..')) {
    throw new Error(`非法路径（禁止越界）：${p}`);
  }
  return segs.join('/');
}

function getCapFs() {
  if (!isCapacitorNative()) return null;
  const w = window as unknown as {
    Capacitor?: {
      Plugins?: {
        Filesystem?: {
          writeFile: (o: { path: string; data: string; directory: string; encoding?: string; recursive?: boolean }) => Promise<unknown>;
          readFile: (o: { path: string; directory: string; encoding?: string }) => Promise<{ data: string }>;
          deleteFile: (o: { path: string; directory: string }) => Promise<void>;
          readdir: (o: { path: string; directory: string }) => Promise<{ files: Array<{ name: string; type: string; size?: number; mtime?: number }> }>;
          mkdir: (o: { path: string; directory: string; recursive?: boolean }) => Promise<void>;
        };
      };
    };
  };
  return w.Capacitor?.Plugins?.Filesystem ?? null;
}

// Memory fallback for headless/Vitest environments without IndexedDB
const memFiles = new Map<string, StoredFile>();
const memSnaps = new Map<string, StoredSnapshot[]>();
const memKv = new Map<string, unknown>();

async function openIDB(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return null;
  try {
    return await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_FILES)) db.createObjectStore(IDB_FILES, { keyPath: 'path' });
        if (!db.objectStoreNames.contains(IDB_SNAPS)) db.createObjectStore(IDB_SNAPS, { keyPath: 'filePath' });
        if (!db.objectStoreNames.contains(IDB_KV)) db.createObjectStore(IDB_KV);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

async function mirrorOpfsWrite(relPath: string, content: string): Promise<void> {
  const capFs = getCapFs();
  if (capFs) {
    try {
      const b64 = bytesToBase64(new TextEncoder().encode(content));
      await capFs.writeFile({
        path: `TympStudio/${relPath}`,
        data: b64,
        directory: 'DOCUMENTS',
        recursive: true,
      });
    } catch { /* non-fatal mirror */ }
    return;
  }
  try {
    const stor = (navigator as unknown as { storage?: { getDirectory?: () => Promise<FileSystemDirectoryHandle> } }).storage;
    if (!stor?.getDirectory) return;
    let dir = await stor.getDirectory();
    const parts = relPath.split('/');
    for (let i = 0; i < parts.length - 1; i++) {
      dir = await dir.getDirectoryHandle(parts[i], { create: true });
    }
    const fh = await dir.getFileHandle(parts[parts.length - 1], { create: true });
    const wr = await (fh as unknown as { createWritable?: () => Promise<{ write: (s: string) => Promise<void>; close: () => Promise<void> }> }).createWritable?.();
    if (wr) {
      await wr.write(content);
      await wr.close();
    }
  } catch { /* OPFS optional mirror */ }
}

async function mirrorOpfsRead(relPath: string): Promise<string | null> {
  const capFs = getCapFs();
  if (capFs) {
    try {
      const r = await capFs.readFile({ path: `TympStudio/${relPath}`, directory: 'DOCUMENTS' });
      return new TextDecoder('utf-8').decode(base64ToBytes(r.data));
    } catch {
      return null;
    }
  }
  return null;
}

async function mirrorOpfsDelete(relPath: string): Promise<void> {
  const capFs = getCapFs();
  if (capFs) {
    try {
      await capFs.deleteFile({ path: `TympStudio/${relPath}`, directory: 'DOCUMENTS' });
    } catch { /* ignore */ }
    return;
  }
  try {
    const stor = (navigator as unknown as { storage?: { getDirectory?: () => Promise<FileSystemDirectoryHandle> } }).storage;
    if (!stor?.getDirectory) return;
    let dir = await stor.getDirectory();
    const parts = relPath.split('/');
    for (let i = 0; i < parts.length - 1; i++) {
      dir = await dir.getDirectoryHandle(parts[i]);
    }
    await dir.removeEntry(parts[parts.length - 1]);
  } catch { /* ignore */ }
}

export class LocalWorkspaceStore {
  private seeded = false;

  public async ensureSeeded(): Promise<void> {
    if (this.seeded) return;
    this.seeded = true;
    const all = await this.listAllRaw();
    if (all.length === 0) {
      await this.writeFile(STARTER_DEMO_PATH, STARTER_DEMO_CONTENT, 'init', false);
    }
  }

  private async listAllRaw(): Promise<StoredFile[]> {
    const db = await openIDB();
    if (!db) return [...memFiles.values()];
    try {
      return await new Promise<StoredFile[]>((resolve) => {
        const tx = db.transaction(IDB_FILES, 'readonly');
        const req = tx.objectStore(IDB_FILES).getAll();
        req.onsuccess = () => resolve((req.result as StoredFile[]) ?? []);
        req.onerror = () => resolve([]);
      });
    } finally {
      db.close();
    }
  }

  public async listFiles(dir = ''): Promise<WorkspaceEntry[]> {
    await this.ensureSeeded();
    const normDir = dir ? normalizeRelPath(dir) : '';
    const prefix = normDir ? `${normDir}/` : '';
    const all = await this.listAllRaw();
    const seenDirs = new Set<string>();
    const entries: WorkspaceEntry[] = [];

    for (const f of all) {
      if (f.path.endsWith('.tympproj.json')) continue;
      if (prefix && !f.path.startsWith(prefix)) continue;
      const rest = prefix ? f.path.slice(prefix.length) : f.path;
      const slash = rest.indexOf('/');
      if (slash >= 0) {
        const dname = rest.slice(0, slash);
        if (!seenDirs.has(dname)) {
          seenDirs.add(dname);
          entries.push({
            name: dname,
            path: prefix + dname,
            isDir: true,
            size: 0,
            modTime: f.modTime,
            isScore: false,
          });
        }
      } else {
        const low = rest.toLowerCase();
        entries.push({
          name: rest,
          path: f.path,
          isDir: false,
          size: f.size,
          modTime: f.modTime,
          isScore: low.endsWith('.tymp') || low.endsWith('.txt'),
        });
      }
    }
    entries.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name)));
    return entries;
  }

  public async readFile(path: string): Promise<StoredFile | null> {
    const norm = normalizeRelPath(path);
    const db = await openIDB();
    if (!db) return memFiles.get(norm) ?? null;
    try {
      const rec = await new Promise<StoredFile | null>((resolve) => {
        const tx = db.transaction(IDB_FILES, 'readonly');
        const req = tx.objectStore(IDB_FILES).get(norm);
        req.onsuccess = () => resolve((req.result as StoredFile) ?? null);
        req.onerror = () => resolve(null);
      });
      if (rec) return rec;
      // Fallback: check Capacitor Documents/TympStudio if user placed file directly via file manager
      const nativeTxt = await mirrorOpfsRead(norm);
      if (nativeTxt !== null) {
        const sha = await sha256Hex(nativeTxt);
        return { path: norm, content: nativeTxt, sha256: sha, size: new TextEncoder().encode(nativeTxt).byteLength, modTime: new Date().toISOString() };
      }
      return null;
    } finally {
      db.close();
    }
  }

  public async writeFile(
    path: string,
    content: string,
    reason = 'save',
    createSnapshot = true
  ): Promise<{ sha256: string; size: number; modTime: string }> {
    const norm = normalizeRelPath(path);
    if (createSnapshot && !norm.endsWith('.tympproj.json')) {
      const prev = await this.readFile(norm);
      if (prev && prev.content !== content) {
        await this.pushSnapshot(norm, prev.content, reason);
      }
    }
    const sha256 = await sha256Hex(content);
    const size = new TextEncoder().encode(content).byteLength;
    const modTime = new Date().toISOString();
    const rec: StoredFile = { path: norm, content, sha256, size, modTime };

    const db = await openIDB();
    if (!db) {
      memFiles.set(norm, rec);
    } else {
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(IDB_FILES, 'readwrite');
          tx.objectStore(IDB_FILES).put(rec);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
      } finally {
        db.close();
      }
    }
    void mirrorOpfsWrite(norm, content);
    return { sha256, size, modTime };
  }

  public async deleteFile(path: string): Promise<void> {
    const norm = normalizeRelPath(path);
    const db = await openIDB();
    if (!db) {
      memFiles.delete(norm);
      memFiles.delete(`${norm}.tympproj.json`);
    } else {
      try {
        await new Promise<void>((resolve) => {
          const tx = db.transaction(IDB_FILES, 'readwrite');
          tx.objectStore(IDB_FILES).delete(norm);
          tx.objectStore(IDB_FILES).delete(`${norm}.tympproj.json`);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        });
      } finally {
        db.close();
      }
    }
    void mirrorOpfsDelete(norm);
    void mirrorOpfsDelete(`${norm}.tympproj.json`);
  }

  public async readMeta(path: string): Promise<ProjectMeta> {
    const norm = normalizeRelPath(path);
    const f = await this.readFile(`${norm}.tympproj.json`);
    if (f) {
      try {
        const parsed = JSON.parse(f.content) as ProjectMeta;
        if (parsed && typeof parsed === 'object') return parsed;
      } catch { /* fall through */ }
    }
    return { version: 1 };
  }

  public async writeMeta(path: string, meta: ProjectMeta): Promise<void> {
    const norm = normalizeRelPath(path);
    await this.writeFile(`${norm}.tympproj.json`, JSON.stringify(meta, null, 2), 'meta', false);
  }

  private async pushSnapshot(filePath: string, content: string, reason: string): Promise<void> {
    const list = await this.getRawSnapshots(filePath);
    const now = new Date().toISOString();
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    list.unshift({
      id,
      filePath,
      path: `.tymp-snapshots/${filePath}/${id}.tymp`,
      created: now,
      size: new TextEncoder().encode(content).byteLength,
      reason: reason || 'save',
      content,
    });
    const trimmed = list.slice(0, MAX_SNAPSHOTS_PER_FILE);
    const db = await openIDB();
    if (!db) {
      memSnaps.set(filePath, trimmed);
      return;
    }
    try {
      await new Promise<void>((resolve) => {
        const tx = db.transaction(IDB_SNAPS, 'readwrite');
        tx.objectStore(IDB_SNAPS).put({ filePath, items: trimmed });
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } finally {
      db.close();
    }
  }

  private async getRawSnapshots(filePath: string): Promise<StoredSnapshot[]> {
    const norm = normalizeRelPath(filePath);
    const db = await openIDB();
    if (!db) return [...(memSnaps.get(norm) ?? [])];
    try {
      return await new Promise<StoredSnapshot[]>((resolve) => {
        const tx = db.transaction(IDB_SNAPS, 'readonly');
        const req = tx.objectStore(IDB_SNAPS).get(norm);
        req.onsuccess = () => resolve(((req.result as { items?: StoredSnapshot[] })?.items ?? []).slice());
        req.onerror = () => resolve([]);
      });
    } finally {
      db.close();
    }
  }

  public async listSnapshots(filePath: string): Promise<SnapshotInfo[]> {
    const raw = await this.getRawSnapshots(filePath);
    return raw.map(({ id, path, created, size, reason }) => ({ id, path, created, size, reason }));
  }

  public async restoreSnapshot(filePath: string, snapId: string): Promise<{ content: string; sha256: string }> {
    const raw = await this.getRawSnapshots(filePath);
    const hit = raw.find((s) => s.id === snapId);
    if (!hit) throw new Error(`未找到历史快照 ${snapId}`);
    const saved = await this.writeFile(filePath, hit.content, 'restore', true);
    return { content: hit.content, sha256: saved.sha256 };
  }

  // ---- Generic KV helpers for sync index & offline syncOutbox ----
  public async getKV<T>(key: string, fallback: T): Promise<T> {
    const db = await openIDB();
    if (!db) return (memKv.has(key) ? (memKv.get(key) as T) : fallback);
    try {
      return await new Promise<T>((resolve) => {
        const tx = db.transaction(IDB_KV, 'readonly');
        const req = tx.objectStore(IDB_KV).get(key);
        req.onsuccess = () => resolve(req.result !== undefined ? (req.result as T) : fallback);
        req.onerror = () => resolve(fallback);
      });
    } finally {
      db.close();
    }
  }

  public async setKV<T>(key: string, value: T): Promise<void> {
    const db = await openIDB();
    if (!db) {
      memKv.set(key, value);
      return;
    }
    try {
      await new Promise<void>((resolve) => {
        const tx = db.transaction(IDB_KV, 'readwrite');
        tx.objectStore(IDB_KV).put(value, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } finally {
      db.close();
    }
  }

  public async getSyncIndex(): Promise<Record<string, SyncFileRecord>> {
    return this.getKV<Record<string, SyncFileRecord>>('sync_index', {});
  }

  public async setSyncRecord(rec: SyncFileRecord): Promise<void> {
    const idx = await this.getSyncIndex();
    idx[normalizeRelPath(rec.path)] = rec;
    await this.setKV('sync_index', idx);
  }

  public async getOutbox(): Promise<SyncOutboxItem[]> {
    return this.getKV<SyncOutboxItem[]>('sync_outbox', []);
  }

  public async enqueueOutbox(item: Omit<SyncOutboxItem, 'id' | 'queuedAt'>): Promise<SyncOutboxItem[]> {
    const box = await this.getOutbox();
    const norm = normalizeRelPath(item.path);
    // Keep earliest baseSha256 for the same path while updating content to latest edit!
    const existing = box.find((x) => x.path === norm);
    const next: SyncOutboxItem = {
      id: existing?.id ?? `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      path: norm,
      content: item.content,
      baseSha256: existing?.baseSha256 || item.baseSha256,
      reason: item.reason,
      queuedAt: new Date().toISOString(),
      meta: item.meta ?? existing?.meta,
    };
    const filtered = box.filter((x) => x.path !== norm);
    filtered.push(next);
    await this.setKV('sync_outbox', filtered);
    return filtered;
  }

  public async removeOutbox(path: string): Promise<SyncOutboxItem[]> {
    const norm = normalizeRelPath(path);
    const box = (await this.getOutbox()).filter((x) => x.path !== norm);
    await this.setKV('sync_outbox', box);
    return box;
  }

  public async listAllScoresForSync(): Promise<Array<{ path: string; sha256: string; size: number; modTime: string }>> {
    const all = await this.listAllRaw();
    return all.map(({ path, sha256, size, modTime }) => ({ path, sha256, size, modTime }));
  }
}

export const localWorkspace = new LocalWorkspaceStore();
