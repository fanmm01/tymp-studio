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
import {
  base64ToBytes,
  bytesToBase64,
  canUseAndroidSafWorkspace,
  deleteAndroidSafFile,
  getAndroidSafWorkspace,
  isCapacitorNative,
  listAndroidSafFiles,
  readAndroidSafFile,
  writeAndroidSafFile,
} from '../platform/mobileBridge';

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

export const DEFAULT_SYNC_SCOPE = 'local';
const NEW_DEFAULT_SCOPE_PREFIX = 'node:srv-default|https://xingxu-fz.fun';
const LEGACY_DEFAULT_SCOPE_PREFIX = 'node:srv-default|http://154.8.155.71:27865';

/**
 * Builds a deterministic, filesystem-safe scope key isolating local caches,
 * sync indices, sidecar queues, delete tombstones, and outboxes per server node
 * (and optional workspace root).
 */
export function buildSyncScopeKey(
  serverId?: string | null,
  baseUrl?: string | null,
  workspaceRoot?: string | null,
  username?: string | null
): string {
  const sid = (serverId || '').trim();
  const url = (baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
  const ws = (workspaceRoot || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const user = (username || '').trim().toLowerCase();
  if (!sid && !url && !ws && !user) return DEFAULT_SYNC_SCOPE;
  const parts = [sid || 'same-origin'];
  if (url) parts.push(url);
  if (user) parts.push(`u:${user}`);
  if (ws) parts.push(ws);
  return 'node:' + parts.join('|');
}

function safeScopeDir(scope: string): string {
  return scope.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 96) || 'default';
}

function storageKeyFor(scope: string, normPath: string): string {
  if (!scope || scope === DEFAULT_SYNC_SCOPE) return normPath;
  return `@scope/${scope}/${normPath}`;
}

function mirrorPathFor(scope: string, normPath: string): string {
  if (!scope || scope === DEFAULT_SYNC_SCOPE) return normPath;
  return `remotes/${safeScopeDir(scope)}/${normPath}`;
}

function stripScopePrefix(scope: string, storedPath: string): string | null {
  if (!scope || scope === DEFAULT_SYNC_SCOPE) {
    if (storedPath.startsWith('@scope/')) return null;
    return storedPath;
  }
  const pref = `@scope/${scope}/`;
  if (!storedPath.startsWith(pref)) return null;
  return storedPath.slice(pref.length);
}

let revCounter = 0;
function nextRevisionId(): string {
  revCounter += 1;
  return `rev-${Date.now().toString(36)}-${revCounter.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export interface SyncFileRecord {
  path: string;
  scopeKey?: string;
  workspaceRoot?: string;
  baseSha256: string;
  localSha256: string;
  remoteSha256: string;
  baseMetaSha256?: string;
  localMetaSha256?: string;
  remoteMetaSha256?: string;
  updatedAt: string;
}

export type SyncOutboxOp = 'save' | 'create' | 'delete';

export interface SyncOutboxItem {
  id: string;
  revisionId: string;
  scopeKey: string;
  workspaceRoot?: string;
  op: SyncOutboxOp;
  path: string;
  content: string;
  localSha256: string;
  baseSha256: string;
  reason: string;
  queuedAt: string;
  meta?: ProjectMeta;
}

export interface SyncMetaOutboxItem {
  revisionId: string;
  scopeKey: string;
  workspaceRoot?: string;
  path: string;
  meta: ProjectMeta;
  metaSha256: string;
  baseMetaSha256: string;
  queuedAt: string;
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
  private seededScopes = new Set<string>();
  private migratedScopes = new Set<string>();
  private migrationPromises = new Map<string, Promise<void>>();
  private activeScope = DEFAULT_SYNC_SCOPE;
  private kvLock: Promise<void> = Promise.resolve();
  private safWorkspace: { treeUri: string; displayName: string } | null = null;
  private safInitialized = false;

  /**
   * One-time idempotent scope carryover when the default official server migrated from
   * `http://154.8.155.71:27865` to `https://xingxu-fz.fun`. Preserves offline edits,
   * snapshots, sync indices, and pending outbox queues without overwriting newer records.
   */
  public async migrateLegacyDefaultScopeIfNeeded(scopeKey?: string): Promise<void> {
    const scope = (scopeKey || this.activeScope || DEFAULT_SYNC_SCOPE).trim() || DEFAULT_SYNC_SCOPE;
    if (!scope.startsWith(NEW_DEFAULT_SCOPE_PREFIX)) return;
    if (this.migratedScopes.has(scope)) return;
    const inflight = this.migrationPromises.get(scope);
    if (inflight) return inflight;

    const legacyScope = LEGACY_DEFAULT_SCOPE_PREFIX + scope.slice(NEW_DEFAULT_SCOPE_PREFIX.length);
    const task = (async () => {
      const markerKey = `scope_migrated_v1::${scope}`;
      const done = await this.getKV<string>(markerKey, '');
      if (done === '1') {
        this.migratedScopes.add(scope);
        return;
      }

      const legacyPrefix = `@scope/${legacyScope}/`;
      const newPrefix = `@scope/${scope}/`;

      // 1. Migrate cached files & snapshots (IDB or in-memory test store)
      const db = await openIDB();
      if (!db) {
        const legacyFileKeys = [...memFiles.keys()].filter((k) => k.startsWith(legacyPrefix));
        for (const oldKey of legacyFileKeys) {
          const rel = oldKey.slice(legacyPrefix.length);
          const newKey = newPrefix + rel;
          const rec = memFiles.get(oldKey);
          if (rec && !memFiles.has(newKey)) {
            memFiles.set(newKey, { ...rec, path: newKey });
          }
          memFiles.delete(oldKey);
        }
        const legacySnapKeys = [...memSnaps.keys()].filter((k) => k.startsWith(legacyPrefix));
        for (const oldKey of legacySnapKeys) {
          const rel = oldKey.slice(legacyPrefix.length);
          const newKey = newPrefix + rel;
          const items = memSnaps.get(oldKey);
          if (items && !memSnaps.has(newKey)) {
            memSnaps.set(newKey, items.slice());
          }
          memSnaps.delete(oldKey);
        }
      } else {
        try {
          await new Promise<void>((resolve) => {
            const tx = db.transaction([IDB_FILES, IDB_SNAPS], 'readwrite');
            const fStore = tx.objectStore(IDB_FILES);
            const sStore = tx.objectStore(IDB_SNAPS);
            const fReq = fStore.getAll();
            fReq.onsuccess = () => {
              const allFiles = (fReq.result as StoredFile[]) ?? [];
              const existingNew = new Set(allFiles.filter((f) => f.path.startsWith(newPrefix)).map((f) => f.path));
              for (const f of allFiles) {
                if (!f.path.startsWith(legacyPrefix)) continue;
                const newKey = newPrefix + f.path.slice(legacyPrefix.length);
                if (!existingNew.has(newKey)) {
                  fStore.put({ ...f, path: newKey });
                }
                fStore.delete(f.path);
              }
            };
            const sReq = sStore.getAll();
            sReq.onsuccess = () => {
              const allSnaps = (sReq.result as Array<{ filePath: string; items?: StoredSnapshot[] }>) ?? [];
              const existingNew = new Set(allSnaps.filter((s) => s.filePath.startsWith(newPrefix)).map((s) => s.filePath));
              for (const s of allSnaps) {
                if (!s.filePath.startsWith(legacyPrefix)) continue;
                const newKey = newPrefix + s.filePath.slice(legacyPrefix.length);
                if (!existingNew.has(newKey)) {
                  sStore.put({ filePath: newKey, items: s.items ?? [] });
                }
                sStore.delete(s.filePath);
              }
            };
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
            tx.onabort = () => resolve();
          });
        } finally {
          db.close();
        }
      }

      // 2. Migrate sync_index_v2, sync_outbox_v2, and sync_meta_outbox_v2 atomically under KV lock
      await this.runWithKvLock(async () => {
        const oldIdxKey = this.syncIndexKey(legacyScope);
        const newIdxKey = this.syncIndexKey(scope);
        const oldIdx = await this.getKV<Record<string, SyncFileRecord>>(oldIdxKey, {});
        if (Object.keys(oldIdx).length > 0) {
          const newIdx = await this.getKV<Record<string, SyncFileRecord>>(newIdxKey, {});
          for (const [p, rec] of Object.entries(oldIdx)) {
            if (!newIdx[p]) {
              newIdx[p] = { ...rec, scopeKey: scope };
            }
          }
          await this.setKV(newIdxKey, newIdx);
          await this.setKV(oldIdxKey, {});
        }

        const oldOutKey = this.outboxKey(legacyScope);
        const newOutKey = this.outboxKey(scope);
        const oldOut = await this.getKV<SyncOutboxItem[]>(oldOutKey, []);
        if (oldOut.length > 0) {
          const newOut = await this.getKV<SyncOutboxItem[]>(newOutKey, []);
          const seen = new Set(newOut.map((x) => x.path));
          for (const item of oldOut) {
            if (!seen.has(item.path)) {
              newOut.push({ ...item, scopeKey: scope });
              seen.add(item.path);
            }
          }
          await this.setKV(newOutKey, newOut);
          await this.setKV(oldOutKey, []);
        }

        const oldMetaKey = this.metaOutboxKey(legacyScope);
        const newMetaKey = this.metaOutboxKey(scope);
        const oldMeta = await this.getKV<SyncMetaOutboxItem[]>(oldMetaKey, []);
        if (oldMeta.length > 0) {
          const newMeta = await this.getKV<SyncMetaOutboxItem[]>(newMetaKey, []);
          const seen = new Set(newMeta.map((x) => x.path));
          for (const item of oldMeta) {
            if (!seen.has(item.path)) {
              newMeta.push({ ...item, scopeKey: scope });
              seen.add(item.path);
            }
          }
          await this.setKV(newMetaKey, newMeta);
          await this.setKV(oldMetaKey, []);
        }

        await this.setKV(markerKey, '1');
      });

      this.migratedScopes.add(scope);
    })();

    this.migrationPromises.set(scope, task);
    try {
      await task;
    } finally {
      this.migrationPromises.delete(scope);
    }
  }

  public async initSafWorkspace(): Promise<{ treeUri: string; displayName: string } | null> {
    if (!canUseAndroidSafWorkspace()) {
      this.safWorkspace = null;
      this.safInitialized = true;
      return null;
    }
    const info = await getAndroidSafWorkspace();
    this.safInitialized = true;
    if (info.configured && info.treeUri) {
      this.safWorkspace = {
        treeUri: info.treeUri,
        displayName: info.displayName || 'Custom Folder',
      };
    } else {
      this.safWorkspace = null;
    }
    return this.safWorkspace;
  }

  public getSafWorkspace(): { treeUri: string; displayName: string } | null {
    return this.safWorkspace;
  }

  public setSafWorkspace(ws: { treeUri: string; displayName: string } | null): void {
    this.safWorkspace = ws;
    this.safInitialized = true;
  }

  private async ensureSafReady(scope: string): Promise<{ treeUri: string; displayName: string } | null> {
    if (scope !== DEFAULT_SYNC_SCOPE) return null;
    if (!this.safInitialized && canUseAndroidSafWorkspace()) {
      await this.initSafWorkspace();
    }
    return this.safWorkspace;
  }

  private snapScopeFor(scope: string, saf: { treeUri: string; displayName: string } | null): string {
    if (saf && scope === DEFAULT_SYNC_SCOPE) {
      return `saf:${saf.treeUri}`;
    }
    return scope;
  }

  private runWithKvLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.kvLock;
    let release!: () => void;
    this.kvLock = new Promise<void>((res) => {
      release = res;
    });
    return prev.then(fn).finally(() => release());
  }

  public setActiveScope(scopeKey: string): void {
    this.activeScope = (scopeKey || '').trim() || DEFAULT_SYNC_SCOPE;
    if (this.activeScope.startsWith(NEW_DEFAULT_SCOPE_PREFIX)) {
      void this.migrateLegacyDefaultScopeIfNeeded(this.activeScope);
    }
  }

  public getActiveScope(): string {
    return this.activeScope;
  }

  /** Resets in-memory fallback tables (used exclusively in headless Vitest suites). */
  public resetMemoryForTest(): void {
    memFiles.clear();
    memSnaps.clear();
    memKv.clear();
    this.seededScopes.clear();
    this.migratedScopes.clear();
    this.migrationPromises.clear();
    this.activeScope = DEFAULT_SYNC_SCOPE;
    this.safWorkspace = null;
    this.safInitialized = false;
  }

  public async ensureSeeded(scopeKey?: string): Promise<void> {
    const scope = (scopeKey || this.activeScope || DEFAULT_SYNC_SCOPE).trim() || DEFAULT_SYNC_SCOPE;
    // Only seed the starter offline demo inside the standalone 'local' workspace so remote node
    // caches or user-picked SAF folders never fabricate unrequested files.
    if (scope !== DEFAULT_SYNC_SCOPE) return;
    if (await this.ensureSafReady(scope)) return;
    if (this.seededScopes.has(scope)) return;
    this.seededScopes.add(scope);
    const all = await this.listAllRaw(scope);
    if (all.length === 0) {
      await this.writeFile(STARTER_DEMO_PATH, STARTER_DEMO_CONTENT, 'init', false, scope);
    }
  }

  private async listAllRaw(scopeKey?: string): Promise<StoredFile[]> {
    const scope = (scopeKey || this.activeScope || DEFAULT_SYNC_SCOPE).trim() || DEFAULT_SYNC_SCOPE;
    await this.migrateLegacyDefaultScopeIfNeeded(scope);
    const db = await openIDB();
    let raw: StoredFile[];
    if (!db) {
      raw = [...memFiles.values()];
    } else {
      try {
        raw = await new Promise<StoredFile[]>((resolve) => {
          const tx = db.transaction(IDB_FILES, 'readonly');
          const req = tx.objectStore(IDB_FILES).getAll();
          req.onsuccess = () => resolve((req.result as StoredFile[]) ?? []);
          req.onerror = () => resolve([]);
        });
      } finally {
        db.close();
      }
    }
    const out: StoredFile[] = [];
    for (const f of raw) {
      const stripped = stripScopePrefix(scope, f.path);
      if (stripped !== null) {
        out.push({ ...f, path: stripped });
      }
    }
    return out;
  }

  public async listFiles(dir = '', scopeKey?: string): Promise<WorkspaceEntry[]> {
    const scope = (scopeKey || this.activeScope || DEFAULT_SYNC_SCOPE).trim() || DEFAULT_SYNC_SCOPE;
    const saf = await this.ensureSafReady(scope);
    if (saf) {
      const normDir = dir ? normalizeRelPath(dir) : '';
      const prefix = normDir ? `${normDir}/` : '';
      const raw = await listAndroidSafFiles();
      const entries: WorkspaceEntry[] = [];
      for (const f of raw) {
        const fp = normalizeRelPath(f.path);
        if (prefix && !fp.startsWith(prefix)) continue;
        const rest = prefix ? fp.slice(prefix.length) : fp;
        if (!rest) continue;
        // When browsing a specific subdirectory, list its direct children;
        // when listing the workspace root (dir === ''), emit nested files recursively
        // to match Go `Store.ListFiles("")` so the sidebar folder tree shows all nested scores.
        if (normDir && rest.includes('/')) continue;
        entries.push({
          name: f.name || rest.split('/').pop() || rest,
          path: fp,
          isDir: Boolean(f.isDir),
          size: Number(f.size) || 0,
          modTime: f.modTime || new Date().toISOString(),
          isScore: Boolean(f.isScore),
        });
      }
      entries.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.path.localeCompare(b.path)));
      return entries;
    }
    await this.ensureSeeded(scope);
    const normDir = dir ? normalizeRelPath(dir) : '';
    const prefix = normDir ? `${normDir}/` : '';
    const all = await this.listAllRaw(scope);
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
        // Root listing (`dir === ''`) also emits nested files recursively for LeftSidebar tree grouping.
        if (!normDir) {
          const base = rest.slice(rest.lastIndexOf('/') + 1);
          const low = base.toLowerCase();
          entries.push({
            name: base,
            path: f.path,
            isDir: false,
            size: f.size,
            modTime: f.modTime,
            isScore: low.endsWith('.tymp') || low.endsWith('.txt'),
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
    entries.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.path.localeCompare(b.path)));
    return entries;
  }

  public async readFile(path: string, scopeKey?: string): Promise<StoredFile | null> {
    const scope = (scopeKey || this.activeScope || DEFAULT_SYNC_SCOPE).trim() || DEFAULT_SYNC_SCOPE;
    await this.migrateLegacyDefaultScopeIfNeeded(scope);
    const norm = normalizeRelPath(path);
    const saf = await this.ensureSafReady(scope);
    if (saf) {
      const r = await readAndroidSafFile(norm);
      if (!r.found) return null;
      const text = r.content ?? '';
      const sha256 = await sha256Hex(text);
      return {
        path: norm,
        content: text,
        sha256,
        size: r.size ?? new TextEncoder().encode(text).byteLength,
        modTime: r.modTime || new Date().toISOString(),
      };
    }
    const skey = storageKeyFor(scope, norm);
    const db = await openIDB();
    if (!db) {
      const hit = memFiles.get(skey);
      return hit ? { ...hit, path: norm } : null;
    }
    try {
      const rec = await new Promise<StoredFile | null>((resolve) => {
        const tx = db.transaction(IDB_FILES, 'readonly');
        const req = tx.objectStore(IDB_FILES).get(skey);
        req.onsuccess = () => resolve((req.result as StoredFile) ?? null);
        req.onerror = () => resolve(null);
      });
      if (rec) return { ...rec, path: norm };
      // Fallback: check Capacitor Documents/TympStudio if user placed file directly via file manager
      const nativeTxt = await mirrorOpfsRead(mirrorPathFor(scope, norm));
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
    createSnapshot = true,
    scopeKey?: string,
    expectedSha256?: string
  ): Promise<{ sha256: string; size: number; modTime: string }> {
    const scope = (scopeKey || this.activeScope || DEFAULT_SYNC_SCOPE).trim() || DEFAULT_SYNC_SCOPE;
    await this.migrateLegacyDefaultScopeIfNeeded(scope);
    const norm = normalizeRelPath(path);
    const skey = storageKeyFor(scope, norm);
    const conflict = (currentSha256: string) => Object.assign(new Error('本地文件已被其他标签页修改'), {
      status: 409, code: 'conflict', expectedSha256, currentSha256,
    });
    const saf = await this.ensureSafReady(scope);
    if (saf) {
      const prev = await this.readFile(norm, scope);
      if (expectedSha256 && prev && prev.sha256 !== expectedSha256) throw conflict(prev.sha256);
      if (createSnapshot && !norm.endsWith('.tympproj.json') && prev && prev.content !== content) {
        await this.pushSnapshot(norm, prev.content, reason, this.snapScopeFor(scope, saf));
      }
      const wr = await writeAndroidSafFile(norm, content);
      const sha256 = await sha256Hex(content);
      return {
        sha256,
        size: wr.size ?? new TextEncoder().encode(content).byteLength,
        modTime: wr.modTime || new Date().toISOString(),
      };
    }
    if (createSnapshot && !norm.endsWith('.tympproj.json')) {
      const prev = await this.readFile(norm, scope);
      if (expectedSha256 && prev && prev.sha256 !== expectedSha256) throw conflict(prev.sha256);
      if (prev && prev.content !== content) {
        await this.pushSnapshot(norm, prev.content, reason, scope);
      }
    }
    const sha256 = await sha256Hex(content);
    const size = new TextEncoder().encode(content).byteLength;
    const modTime = new Date().toISOString();
    const rec: StoredFile = { path: skey, content, sha256, size, modTime };

    const db = await openIDB();
    if (!db) {
      const current = memFiles.get(skey);
      if (expectedSha256 && current && current.sha256 !== expectedSha256) throw conflict(current.sha256);
      memFiles.set(skey, rec);
    } else {
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(IDB_FILES, 'readwrite');
          const store = tx.objectStore(IDB_FILES);
          // Keep the final compare and put in the same read/write transaction across tabs.
          if (!expectedSha256) store.put(rec);
          else {
            const request = store.get(skey);
            request.onsuccess = () => {
              const current = request.result as StoredFile | undefined;
              if (current && current.sha256 !== expectedSha256) {
                reject(conflict(current.sha256));
                tx.abort();
              } else store.put(rec);
            };
          }
          tx.onabort = () => reject(tx.error);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
      } finally {
        db.close();
      }
    }
    void mirrorOpfsWrite(mirrorPathFor(scope, norm), content);
    return { sha256, size, modTime };
  }

  public async deleteFile(path: string, scopeKey?: string): Promise<void> {
    const scope = (scopeKey || this.activeScope || DEFAULT_SYNC_SCOPE).trim() || DEFAULT_SYNC_SCOPE;
    await this.migrateLegacyDefaultScopeIfNeeded(scope);
    const norm = normalizeRelPath(path);
    const saf = await this.ensureSafReady(scope);
    if (saf) {
      await deleteAndroidSafFile(norm);
      await deleteAndroidSafFile(`${norm}.tympproj.json`).catch(() => {});
      return;
    }
    const skey = storageKeyFor(scope, norm);
    const mkey = storageKeyFor(scope, `${norm}.tympproj.json`);
    const db = await openIDB();
    if (!db) {
      memFiles.delete(skey);
      memFiles.delete(mkey);
    } else {
      try {
        await new Promise<void>((resolve) => {
          const tx = db.transaction(IDB_FILES, 'readwrite');
          tx.objectStore(IDB_FILES).delete(skey);
          tx.objectStore(IDB_FILES).delete(mkey);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        });
      } finally {
        db.close();
      }
    }
    void mirrorOpfsDelete(mirrorPathFor(scope, norm));
    void mirrorOpfsDelete(mirrorPathFor(scope, `${norm}.tympproj.json`));
  }

  public async readMeta(path: string, scopeKey?: string): Promise<ProjectMeta> {
    const norm = normalizeRelPath(path);
    const f = await this.readFile(`${norm}.tympproj.json`, scopeKey);
    if (f) {
      try {
        const parsed = JSON.parse(f.content) as ProjectMeta;
        if (parsed && typeof parsed === 'object') return parsed;
      } catch { /* fall through */ }
    }
    return { version: 1 };
  }

  public async writeMeta(path: string, meta: ProjectMeta, scopeKey?: string): Promise<{ sha256: string }> {
    const norm = normalizeRelPath(path);
    const res = await this.writeFile(`${norm}.tympproj.json`, JSON.stringify(meta, null, 2), 'meta', false, scopeKey);
    return { sha256: res.sha256 };
  }

  private async pushSnapshot(filePath: string, content: string, reason: string, scopeKey?: string): Promise<void> {
    const scope = (scopeKey || this.activeScope || DEFAULT_SYNC_SCOPE).trim() || DEFAULT_SYNC_SCOPE;
    const norm = normalizeRelPath(filePath);
    const skey = storageKeyFor(scope, norm);
    const list = await this.getRawSnapshots(norm, scope);
    const now = new Date().toISOString();
    if (reason === 'autosave' && list.some(item => item.reason === 'autosave' &&
        item.created.slice(0, 16) === now.slice(0, 16))) return;
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    list.unshift({
      id,
      filePath: norm,
      path: `.tymp-snapshots/${norm}/${id}.tymp`,
      created: now,
      size: new TextEncoder().encode(content).byteLength,
      reason: reason || 'save',
      content,
    });
    const trimmed = list.slice(0, MAX_SNAPSHOTS_PER_FILE);
    const db = await openIDB();
    if (!db) {
      memSnaps.set(skey, trimmed);
      return;
    }
    try {
      await new Promise<void>((resolve) => {
        const tx = db.transaction(IDB_SNAPS, 'readwrite');
        tx.objectStore(IDB_SNAPS).put({ filePath: skey, items: trimmed });
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } finally {
      db.close();
    }
  }

  private async getRawSnapshots(filePath: string, scopeKey?: string): Promise<StoredSnapshot[]> {
    const scope = (scopeKey || this.activeScope || DEFAULT_SYNC_SCOPE).trim() || DEFAULT_SYNC_SCOPE;
    await this.migrateLegacyDefaultScopeIfNeeded(scope);
    const norm = normalizeRelPath(filePath);
    const skey = storageKeyFor(scope, norm);
    const db = await openIDB();
    if (!db) return [...(memSnaps.get(skey) ?? [])];
    try {
      return await new Promise<StoredSnapshot[]>((resolve) => {
        const tx = db.transaction(IDB_SNAPS, 'readonly');
        const req = tx.objectStore(IDB_SNAPS).get(skey);
        req.onsuccess = () => resolve(((req.result as { items?: StoredSnapshot[] })?.items ?? []).slice());
        req.onerror = () => resolve([]);
      });
    } finally {
      db.close();
    }
  }

  public async listSnapshots(filePath: string, scopeKey?: string): Promise<SnapshotInfo[]> {
    const scope = (scopeKey || this.activeScope || DEFAULT_SYNC_SCOPE).trim() || DEFAULT_SYNC_SCOPE;
    const saf = await this.ensureSafReady(scope);
    const raw = await this.getRawSnapshots(filePath, this.snapScopeFor(scope, saf));
    return raw.map(({ id, path, created, size, reason }) => ({ id, path, created, size, reason }));
  }

  public async readSnapshot(filePath: string, snapId: string, scopeKey?: string): Promise<{ content: string }> {
    const scope = (scopeKey || this.activeScope || DEFAULT_SYNC_SCOPE).trim() || DEFAULT_SYNC_SCOPE;
    const saf = await this.ensureSafReady(scope);
    const raw = await this.getRawSnapshots(filePath, this.snapScopeFor(scope, saf));
    const hit = raw.find((s) => s.id === snapId);
    if (!hit) throw new Error(`未找到历史快照 ${snapId}`);
    return { content: hit.content };
  }

  public async restoreSnapshot(filePath: string, snapId: string, scopeKey?: string): Promise<{ content: string; sha256: string }> {
    const scope = (scopeKey || this.activeScope || DEFAULT_SYNC_SCOPE).trim() || DEFAULT_SYNC_SCOPE;
    const saf = await this.ensureSafReady(scope);
    const raw = await this.getRawSnapshots(filePath, this.snapScopeFor(scope, saf));
    const hit = raw.find((s) => s.id === snapId);
    if (!hit) throw new Error(`未找到历史快照 ${snapId}`);
    const saved = await this.writeFile(filePath, hit.content, 'restore', true, scope);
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

  private syncIndexKey(scopeKey?: string): string {
    const scope = (scopeKey || this.activeScope || DEFAULT_SYNC_SCOPE).trim() || DEFAULT_SYNC_SCOPE;
    return `sync_index_v2::${scope}`;
  }

  private outboxKey(scopeKey?: string): string {
    const scope = (scopeKey || this.activeScope || DEFAULT_SYNC_SCOPE).trim() || DEFAULT_SYNC_SCOPE;
    return `sync_outbox_v2::${scope}`;
  }

  private metaOutboxKey(scopeKey?: string): string {
    const scope = (scopeKey || this.activeScope || DEFAULT_SYNC_SCOPE).trim() || DEFAULT_SYNC_SCOPE;
    return `sync_meta_outbox_v2::${scope}`;
  }

  public async getSyncIndex(scopeKey?: string): Promise<Record<string, SyncFileRecord>> {
    await this.migrateLegacyDefaultScopeIfNeeded(scopeKey);
    return this.getKV<Record<string, SyncFileRecord>>(this.syncIndexKey(scopeKey), {});
  }

  public async setSyncRecord(rec: SyncFileRecord, scopeKey?: string): Promise<void> {
    const scope = (scopeKey || rec.scopeKey || this.activeScope || DEFAULT_SYNC_SCOPE).trim() || DEFAULT_SYNC_SCOPE;
    await this.migrateLegacyDefaultScopeIfNeeded(scope);
    await this.runWithKvLock(async () => {
      const k = this.syncIndexKey(scope);
      const idx = await this.getKV<Record<string, SyncFileRecord>>(k, {});
      const norm = normalizeRelPath(rec.path);
      const prev = idx[norm];
      idx[norm] = {
        ...prev,
        ...rec,
        path: norm,
        scopeKey: scope,
      };
      await this.setKV(k, idx);
    });
  }

  public async deleteSyncRecord(path: string, scopeKey?: string): Promise<void> {
    const scope = (scopeKey || this.activeScope || DEFAULT_SYNC_SCOPE).trim() || DEFAULT_SYNC_SCOPE;
    await this.migrateLegacyDefaultScopeIfNeeded(scope);
    await this.runWithKvLock(async () => {
      const k = this.syncIndexKey(scope);
      const idx = await this.getKV<Record<string, SyncFileRecord>>(k, {});
      delete idx[normalizeRelPath(path)];
      await this.setKV(k, idx);
    });
  }

  public async getOutbox(scopeKey?: string): Promise<SyncOutboxItem[]> {
    await this.migrateLegacyDefaultScopeIfNeeded(scopeKey);
    const raw = await this.getKV<SyncOutboxItem[]>(this.outboxKey(scopeKey), []);
    return raw.slice();
  }

  /**
   * Atomically enqueues a scoped score mutation (`save` | `create` | `delete`) with a fresh
   * monotonic `revisionId`. Preserves create-only semantics and earliest `baseSha256`.
   * Returns `null` when a `delete` cancels an unpushed local `create`.
   */
  public async enqueueOutbox(
    item: {
      path: string;
      op?: SyncOutboxOp;
      content: string;
      localSha256?: string;
      baseSha256: string;
      reason: string;
      workspaceRoot?: string;
      meta?: ProjectMeta;
    },
    scopeKey?: string
  ): Promise<SyncOutboxItem | null> {
    const scope = (scopeKey || this.activeScope || DEFAULT_SYNC_SCOPE).trim() || DEFAULT_SYNC_SCOPE;
    await this.migrateLegacyDefaultScopeIfNeeded(scope);
    const norm = normalizeRelPath(item.path);
    const op: SyncOutboxOp = item.op ?? 'save';
    const computedSha = item.localSha256 ?? (op === 'delete' ? '' : await sha256Hex(item.content));

    return this.runWithKvLock(async () => {
      const k = this.outboxKey(scope);
      const box = await this.getKV<SyncOutboxItem[]>(k, []);
      const existing = box.find((x) => x.path === norm);
      const filtered = box.filter((x) => x.path !== norm);

      // Deleting a score that was created locally and never uploaded cancels the pending create.
      if (existing?.op === 'create' && op === 'delete') {
        await this.setKV(k, filtered);
        return null;
      }

      let mergedOp: SyncOutboxOp = op;
      let mergedBase = existing?.baseSha256 || item.baseSha256;

      if (existing?.op === 'create' && op === 'save') {
        // Offline create followed by edits MUST stay create-only (If-None-Match: *).
        mergedOp = 'create';
        mergedBase = '';
      } else if (existing?.op === 'delete' && (op === 'create' || op === 'save')) {
        // Re-creating a path whose remote delete is still unconfirmed becomes a save against old base.
        mergedOp = existing.baseSha256 ? 'save' : 'create';
        mergedBase = existing.baseSha256;
      } else if (op === 'create' && !existing) {
        mergedBase = '';
      }

      const next: SyncOutboxItem = {
        id: existing?.id ?? `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        revisionId: nextRevisionId(),
        scopeKey: scope,
        workspaceRoot: item.workspaceRoot || existing?.workspaceRoot,
        op: mergedOp,
        path: norm,
        content: mergedOp === 'delete' ? '' : item.content,
        localSha256: mergedOp === 'delete' ? '' : computedSha,
        baseSha256: mergedBase,
        reason: item.reason,
        queuedAt: new Date().toISOString(),
        meta: mergedOp === 'delete' ? undefined : (item.meta ?? existing?.meta),
      };
      filtered.push(next);
      await this.setKV(k, filtered);
      return next;
    });
  }

  /**
   * Atomically acknowledges an uploaded outbox revision.
   * If a newer revision (`revisionId !== ackedRevisionId`) was queued while the upload was in flight,
   * the newer entry is PRESERVED and its `baseSha256` advances to `newRemoteSha`!
   */
  public async ackOutboxRevision(
    path: string,
    ackedRevisionId: string,
    ackedOp: SyncOutboxOp,
    newRemoteSha: string,
    scopeKey?: string,
    workspaceRoot?: string
  ): Promise<{ removed: boolean; superseded: boolean }> {
    const scope = (scopeKey || this.activeScope || DEFAULT_SYNC_SCOPE).trim() || DEFAULT_SYNC_SCOPE;
    const norm = normalizeRelPath(path);
    return this.runWithKvLock(async () => {
      const okKey = this.outboxKey(scope);
      const ikKey = this.syncIndexKey(scope);
      const box = await this.getKV<SyncOutboxItem[]>(okKey, []);
      const idx = await this.getKV<Record<string, SyncFileRecord>>(ikKey, {});
      const cur = box.find((x) => x.path === norm);
      const now = new Date().toISOString();

      if (cur && cur.revisionId !== ackedRevisionId) {
        // Newer revision arrived while old upload was in flight — keep it & advance its base!
        const updated: SyncOutboxItem = { ...cur };
        if (ackedOp === 'delete') {
          if (updated.op === 'save') {
            updated.op = 'create';
            updated.baseSha256 = '';
          }
          delete idx[norm];
        } else if (newRemoteSha) {
          updated.baseSha256 = newRemoteSha;
          if (updated.op === 'create') {
            updated.op = 'save';
          }
          idx[norm] = {
            ...idx[norm],
            path: norm,
            scopeKey: scope,
            workspaceRoot: workspaceRoot || idx[norm]?.workspaceRoot,
            baseSha256: newRemoteSha,
            localSha256: updated.localSha256 || idx[norm]?.localSha256 || newRemoteSha,
            remoteSha256: newRemoteSha,
            updatedAt: now,
          };
        }
        await this.setKV(okKey, box.map((x) => (x.path === norm ? updated : x)));
        await this.setKV(ikKey, idx);
        return { removed: false, superseded: true };
      }

      // Current entry matches acknowledged revision (or was already removed).
      const nextBox = box.filter((x) => x.path !== norm);
      await this.setKV(okKey, nextBox);
      if (ackedOp === 'delete') {
        delete idx[norm];
      } else if (newRemoteSha) {
        idx[norm] = {
          ...idx[norm],
          path: norm,
          scopeKey: scope,
          workspaceRoot: workspaceRoot || idx[norm]?.workspaceRoot,
          baseSha256: newRemoteSha,
          localSha256: newRemoteSha,
          remoteSha256: newRemoteSha,
          updatedAt: now,
        };
      }
      await this.setKV(ikKey, idx);
      return { removed: Boolean(cur), superseded: false };
    });
  }

  public async removeOutbox(path: string, scopeKey?: string): Promise<SyncOutboxItem[]> {
    const scope = (scopeKey || this.activeScope || DEFAULT_SYNC_SCOPE).trim() || DEFAULT_SYNC_SCOPE;
    const norm = normalizeRelPath(path);
    return this.runWithKvLock(async () => {
      const k = this.outboxKey(scope);
      const box = (await this.getKV<SyncOutboxItem[]>(k, [])).filter((x) => x.path !== norm);
      await this.setKV(k, box);
      return box;
    });
  }

  // ---- Scoped sidecar metadata (.tympproj.json) outbox ----
  public async getMetaOutbox(scopeKey?: string): Promise<SyncMetaOutboxItem[]> {
    await this.migrateLegacyDefaultScopeIfNeeded(scopeKey);
    const raw = await this.getKV<SyncMetaOutboxItem[]>(this.metaOutboxKey(scopeKey), []);
    return raw.slice();
  }

  public async enqueueMetaOutbox(
    item: {
      path: string;
      meta: ProjectMeta;
      metaSha256?: string;
      baseMetaSha256?: string;
      workspaceRoot?: string;
    },
    scopeKey?: string
  ): Promise<SyncMetaOutboxItem> {
    const scope = (scopeKey || this.activeScope || DEFAULT_SYNC_SCOPE).trim() || DEFAULT_SYNC_SCOPE;
    await this.migrateLegacyDefaultScopeIfNeeded(scope);
    const norm = normalizeRelPath(item.path);
    const metaSha = item.metaSha256 ?? (await sha256Hex(JSON.stringify(item.meta, null, 2)));
    return this.runWithKvLock(async () => {
      const k = this.metaOutboxKey(scope);
      const box = await this.getKV<SyncMetaOutboxItem[]>(k, []);
      const existing = box.find((x) => x.path === norm);
      const filtered = box.filter((x) => x.path !== norm);
      const next: SyncMetaOutboxItem = {
        revisionId: nextRevisionId(),
        scopeKey: scope,
        workspaceRoot: item.workspaceRoot || existing?.workspaceRoot,
        path: norm,
        meta: item.meta,
        metaSha256: metaSha,
        baseMetaSha256: existing?.baseMetaSha256 || item.baseMetaSha256 || '',
        queuedAt: new Date().toISOString(),
      };
      filtered.push(next);
      await this.setKV(k, filtered);
      return next;
    });
  }

  public async ackMetaOutboxRevision(
    path: string,
    ackedRevisionId: string,
    ackedMetaSha: string,
    scopeKey?: string
  ): Promise<{ removed: boolean; superseded: boolean }> {
    const scope = (scopeKey || this.activeScope || DEFAULT_SYNC_SCOPE).trim() || DEFAULT_SYNC_SCOPE;
    const norm = normalizeRelPath(path);
    return this.runWithKvLock(async () => {
      const mk = this.metaOutboxKey(scope);
      const ik = this.syncIndexKey(scope);
      const box = await this.getKV<SyncMetaOutboxItem[]>(mk, []);
      const idx = await this.getKV<Record<string, SyncFileRecord>>(ik, {});
      const cur = box.find((x) => x.path === norm);
      const prev = idx[norm];
      if (prev) {
        idx[norm] = {
          ...prev,
          baseMetaSha256: ackedMetaSha,
          remoteMetaSha256: ackedMetaSha,
          localMetaSha256: cur && cur.revisionId !== ackedRevisionId ? cur.metaSha256 : ackedMetaSha,
          updatedAt: new Date().toISOString(),
        };
        await this.setKV(ik, idx);
      }
      if (cur && cur.revisionId !== ackedRevisionId) {
        const updated = { ...cur, baseMetaSha256: ackedMetaSha };
        await this.setKV(mk, box.map((x) => (x.path === norm ? updated : x)));
        return { removed: false, superseded: true };
      }
      await this.setKV(mk, box.filter((x) => x.path !== norm));
      return { removed: Boolean(cur), superseded: false };
    });
  }

  public async removeMetaOutbox(path: string, scopeKey?: string): Promise<void> {
    const scope = (scopeKey || this.activeScope || DEFAULT_SYNC_SCOPE).trim() || DEFAULT_SYNC_SCOPE;
    const norm = normalizeRelPath(path);
    await this.runWithKvLock(async () => {
      const mk = this.metaOutboxKey(scope);
      const box = (await this.getKV<SyncMetaOutboxItem[]>(mk, [])).filter((x) => x.path !== norm);
      await this.setKV(mk, box);
    });
  }

  public async getPendingCount(scopeKey?: string): Promise<number> {
    const [files, metas] = await Promise.all([this.getOutbox(scopeKey), this.getMetaOutbox(scopeKey)]);
    return files.length + metas.length;
  }

  public async listAllScoresForSync(scopeKey?: string): Promise<Array<{ path: string; sha256: string; size: number; modTime: string }>> {
    const all = await this.listAllRaw(scopeKey);
    return all.map(({ path, sha256, size, modTime }) => ({ path, sha256, size, modTime }));
  }
}

export const localWorkspace = new LocalWorkspaceStore();
