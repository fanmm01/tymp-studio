/**
 * HybridSyncBackend — First-class Offline + Online Dual-Mode Engine (Decision B):
 *   - Strict per-node & workspace isolation: every local cache, syncIndex, file outbox,
 *     sidecar metaOutbox, delete tombstone, and conflict list is bound to its source `scopeKey`,
 *     and every sync/upload pins its `RemoteTargetConfig` upfront so switching nodes mid-flight
 *     NEVER leaks Node A's edits onto Node B.
 *   - Atomic create-only (`If-None-Match: *` / `createOnly: true`) for online & offline score creation.
 *   - Monotonic `revisionId` outbox acknowledgements so a delayed v1 upload completion NEVER deletes
 *     a newer v2 edit queued while v1 was in flight (v2's `baseSha256` advances automatically).
 *   - Scoped sidecar metadata queue (`metaOutbox`) so offline lyric drafts & mixer settings survive
 *     reconnect and remote reloads.
 *   - Scoped `delete` tombstones with `If-Match` 409 conflict checks so offline deletes replay cleanly
 *     and are never resurrected by `syncNow()`.
 */
import { getNetworkStatus, subscribeNetworkStatus } from '../platform/mobileBridge';
import {
  buildSyncScopeKey,
  localWorkspace,
  normalizeRelPath,
  type SyncMetaOutboxItem,
  type SyncOutboxItem,
} from '../storage/opfsStore';
import type {
  ApiError,
  EventHandlers,
  StudioBackend,
  SyncConflictInfo,
  SyncSummary,
} from './backend';
import { LocalWasmBackend } from './localWasmBackend';
import { RemoteDirectBackend, type RemoteTargetConfig } from './remoteDirectBackend';
import type { FileReadResult, ProjectMeta, SystemInfo, WorkspaceEntry } from './types';

function isNetworkFailure(err: unknown): boolean {
  if (!err) return false;
  const apiErr = err as ApiError;
  if (typeof apiErr.status === 'number') return apiErr.status >= 502 && apiErr.status <= 504;
  const msg = err instanceof Error ? err.message : String(err);
  return /failed to fetch|fetch failed|networkerror|load failed|abort|timeout|offline|ecconn|econnrefused/i.test(msg);
}

// The offline system-info response describes the local cache, never a server directory.
function remoteRoot(requested?: string, fallback?: string) {
  return requested && !requested.startsWith('local://') ? requested : fallback;
}

interface PinnedContext {
  target: RemoteTargetConfig;
  scopeKey: string;
  workspaceRoot?: string;
  remote: RemoteDirectBackend;
}

export class HybridSyncBackend implements StudioBackend {
  public readonly kind = 'hybrid' as const;
  private syncingScopes = new Set<string>();
  private onStateChanged?: () => void;
  private conflictsByScope = new Map<string, SyncConflictInfo[]>();
  private lastScopeKey = 'node:same-origin';

  constructor(
    private readonly local: LocalWasmBackend,
    private readonly remote: RemoteDirectBackend,
    onStateChanged?: () => void
  ) {
    this.onStateChanged = onStateChanged;
  }

  private async pinContext(): Promise<PinnedContext> {
    const target = await this.remote.snapshotTarget();
    const scopeKey = buildSyncScopeKey(target.profileId, target.baseUrl, target.workspaceRoot, target.username);
    this.lastScopeKey = scopeKey;
    return {
      target,
      scopeKey,
      workspaceRoot: target.workspaceRoot || undefined,
      remote: this.remote.withPinnedTarget(target),
    };
  }

  private setScopeConflict(scopeKey: string, info: SyncConflictInfo): void {
    const cur = this.conflictsByScope.get(scopeKey) ?? [];
    const next = [...cur.filter((c) => c.path !== info.path), { ...info, scopeKey }];
    this.conflictsByScope.set(scopeKey, next);
  }

  private clearScopeConflict(scopeKey: string, path: string): void {
    const norm = normalizeRelPath(path);
    const cur = this.conflictsByScope.get(scopeKey);
    if (!cur) return;
    this.conflictsByScope.set(scopeKey, cur.filter((c) => c.path !== norm));
  }

  public getConflicts(scopeKey?: string): SyncConflictInfo[] {
    const k = scopeKey || this.lastScopeKey;
    return (this.conflictsByScope.get(k) ?? []).slice();
  }

  public async getPendingCount(scopeKey?: string): Promise<number> {
    const k = scopeKey || (await this.pinContext()).scopeKey;
    return localWorkspace.getPendingCount(k);
  }

  public soundFontRequest() {
    return this.remote.soundFontRequest();
  }

  private withBootTimeout<T>(p: Promise<T>, ms = 4500): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    return Promise.race([
      p.finally(() => {
        if (timer !== null) clearTimeout(timer);
      }),
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error('remote probe timeout')), ms);
      }),
    ]);
  }

  public async authStatus() {
    const net = await getNetworkStatus();
    if (!net.connected) return this.local.authStatus();
    try {
      return await this.withBootTimeout(this.remote.authStatus());
    } catch {
      return this.local.authStatus();
    }
  }

  public login(secret: string, rememberMe?: boolean) {
    return this.remote.login(secret, rememberMe);
  }

  public loginAccount(username: string, password: string, rememberMe?: boolean) {
    return this.remote.loginAccount(username, password, rememberMe);
  }

  public registerAccount(username: string, password: string, inviteCode = '', rememberMe?: boolean) {
    return this.remote.registerAccount(username, password, inviteCode, rememberMe);
  }

  public redeemInviteCode(inviteCode: string) {
    return this.remote.redeemInviteCode(inviteCode);
  }

  public async logout() {
    try {
      return await this.remote.logout();
    } catch {
      return { ok: true };
    }
  }

  public async systemInfo(refresh = false): Promise<SystemInfo> {
    const net = await getNetworkStatus();
    if (!net.connected) return this.local.systemInfo();
    try {
      const info = await this.withBootTimeout(this.remote.systemInfo(refresh));
      return {
        ...info,
        capabilities: { ...info.capabilities, hasSvpC: true },
      };
    } catch {
      return this.local.systemInfo();
    }
  }

  public instruments() {
    return this.local.instruments().catch(() => this.remote.instruments());
  }

  public async listFiles(dir = ''): Promise<WorkspaceEntry[]> {
    const ctx = await this.pinContext();
    const outbox = await localWorkspace.getOutbox(ctx.scopeKey);
    const deletedSet = new Set(outbox.filter((x) => x.op === 'delete').map((x) => x.path));
    const localList = (await this.local.listFiles(dir, ctx.scopeKey)).filter((e) => !deletedSet.has(e.path));
    try {
      const net = await getNetworkStatus();
      if (!net.connected) return localList;
      const remoteList = await this.withBootTimeout(ctx.remote.listFiles(dir), 5000);
      const byPath = new Map<string, WorkspaceEntry>();
      for (const e of localList) byPath.set(e.path, e);
      for (const e of remoteList) {
        if (!deletedSet.has(e.path)) {
          byPath.set(e.path, e);
        }
      }
      return [...byPath.values()].sort((a, b) =>
        a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name)
      );
    } catch {
      return localList;
    }
  }

  public async openFile(path: string): Promise<FileReadResult> {
    const ctx = await this.pinContext();
    const norm = normalizeRelPath(path);
    const [outbox, metaOutbox] = await Promise.all([
      localWorkspace.getOutbox(ctx.scopeKey),
      localWorkspace.getMetaOutbox(ctx.scopeKey),
    ]);
    const pendingFile = outbox.find((x) => x.path === norm);
    if (pendingFile?.op === 'delete') {
      const err = new Error(`文件已在本地删除（等待同步至远端）: ${norm}`) as ApiError;
      err.status = 404;
      throw err;
    }
    const pendingMeta = metaOutbox.find((x) => x.path === norm);
    const localRec = await localWorkspace.readFile(norm, ctx.scopeKey);

    if (!pendingFile) {
      try {
        const net = await getNetworkStatus();
        if (net.connected) {
          const remoteRes = await ctx.remote.openFileRaw(norm).catch(() => ctx.remote.openFile(norm));
          // Re-check outbox after await so we don't clobber an edit/delete saved while fetching!
          const [latestBox, latestMetaBox] = await Promise.all([
            localWorkspace.getOutbox(ctx.scopeKey),
            localWorkspace.getMetaOutbox(ctx.scopeKey),
          ]);
          const latestPendingFile = latestBox.find((x) => x.path === norm);
          const latestPendingMeta = latestMetaBox.find((x) => x.path === norm) ?? pendingMeta;
          if (!latestPendingFile) {
            await localWorkspace.writeFile(
              norm,
              remoteRes.content,
              'sync-pull',
              Boolean(localRec && localRec.content !== remoteRes.content),
              ctx.scopeKey
            );
            let effectiveMeta: ProjectMeta;
            let metaShaUpdate: { baseMetaSha256?: string; localMetaSha256?: string; remoteMetaSha256?: string } = {};
            if (latestPendingMeta) {
              // Preserve unsynced local sidecar changes (e.g. offline lyric drafts / mixer tweaks)!
              effectiveMeta = latestPendingMeta.meta;
            } else {
              effectiveMeta = remoteRes.meta ?? { version: 1 };
              if (remoteRes.meta) {
                const wm = await localWorkspace.writeMeta(norm, remoteRes.meta, ctx.scopeKey);
                metaShaUpdate = {
                  baseMetaSha256: wm.sha256,
                  localMetaSha256: wm.sha256,
                  remoteMetaSha256: wm.sha256,
                };
              }
            }
            await localWorkspace.setSyncRecord(
              {
                path: norm,
                scopeKey: ctx.scopeKey,
                workspaceRoot: ctx.workspaceRoot,
                baseSha256: remoteRes.sha256,
                localSha256: remoteRes.sha256,
                remoteSha256: remoteRes.sha256,
                ...metaShaUpdate,
                updatedAt: new Date().toISOString(),
              },
              ctx.scopeKey
            );
            const ast = await this.local.parseAST(remoteRes.content, false).catch(() => remoteRes.ast);
            return { ...remoteRes, meta: effectiveMeta, ast, parseError: undefined };
          }
        }
      } catch {
        // Offline or transient failure — seamlessly serve cached local file!
      }
    }
    return this.local.openFile(norm, ctx.scopeKey);
  }

  public async saveFile(
    path: string,
    content: string,
    reason = 'save',
    opts?: { expectedSha256?: string; workspaceRoot?: string; force?: boolean; createOnly?: boolean }
  ): Promise<{ ok: boolean; sha256: string; queued?: boolean }> {
    const ctx = await this.pinContext();
    return this.saveFileWithContext(ctx, path, content, reason, opts);
  }

  private async saveFileWithContext(
    ctx: PinnedContext,
    path: string,
    content: string,
    reason = 'save',
    opts?: { expectedSha256?: string; workspaceRoot?: string; force?: boolean; createOnly?: boolean }
  ): Promise<{ ok: boolean; sha256: string; queued?: boolean }> {
    const norm = normalizeRelPath(path);
    const effectiveWs = remoteRoot(opts?.workspaceRoot, ctx.workspaceRoot);

    // Persist locally before queuing a revision against the remote base.
    const localSaved = await localWorkspace.writeFile(norm, content, reason, true, ctx.scopeKey,
      opts?.force ? undefined : opts?.expectedSha256);
    const syncIdx = await localWorkspace.getSyncIndex(ctx.scopeKey);
    const baseSha = opts?.force ? '' : opts?.expectedSha256 || syncIdx[norm]?.baseSha256 || '';

    const queued = await localWorkspace.enqueueOutbox(
      {
        path: norm,
        op: opts?.createOnly && !opts.force ? 'create' : 'save',
        content,
        localSha256: localSaved.sha256,
        baseSha256: baseSha,
        reason,
        workspaceRoot: effectiveWs,
      },
      ctx.scopeKey
    );
    const rev = queued?.revisionId ?? '';
    const op = queued?.op ?? 'save';
    const sendBase = opts?.force ? '' : queued?.baseSha256 ?? baseSha;

    await localWorkspace.setSyncRecord(
      {
        path: norm,
        scopeKey: ctx.scopeKey,
        workspaceRoot: effectiveWs,
        baseSha256: syncIdx[norm]?.baseSha256 ?? baseSha,
        localSha256: localSaved.sha256,
        remoteSha256: syncIdx[norm]?.remoteSha256 ?? baseSha,
        updatedAt: new Date().toISOString(),
      },
      ctx.scopeKey
    );

    const net = await getNetworkStatus();
    if (!net.connected) {
      this.onStateChanged?.();
      return { ok: true, sha256: localSaved.sha256, queued: true };
    }

    try {
      const pushed = await ctx.remote.saveFile(norm, content, reason, {
        expectedSha256: op === 'create' || opts?.force ? undefined : (sendBase || undefined),
        workspaceRoot: effectiveWs,
        force: opts?.force,
        createOnly: op === 'create' && !opts?.force,
      });
      await localWorkspace.ackOutboxRevision(norm, rev, op, pushed.sha256, ctx.scopeKey, effectiveWs);
      this.clearScopeConflict(ctx.scopeKey, norm);
      this.onStateChanged?.();
      return { ok: true, sha256: pushed.sha256, queued: false };
    } catch (err) {
      const ae = err as ApiError;
      if (ae.status === 409) {
        this.setScopeConflict(ctx.scopeKey, {
          path: norm,
          kind: op === 'create' || ae.code === 'file_exists' ? 'create-exists' : 'modify',
          localSha256: localSaved.sha256,
          remoteSha256: ae.currentSha256 || '',
          baseSha256: sendBase,
          remoteMtime: ae.mtime,
          localContent: content,
        });
        this.onStateChanged?.();
        throw err;
      }
      if (isNetworkFailure(err)) {
        this.onStateChanged?.();
        return { ok: true, sha256: localSaved.sha256, queued: true };
      }
      throw err;
    }
  }

  public async flushOutbox(pinnedCtx?: PinnedContext): Promise<{ pushed: number; conflicts: SyncConflictInfo[]; errors: string[] }> {
    const ctx = pinnedCtx ?? (await this.pinContext());
    const items: SyncOutboxItem[] = await localWorkspace.getOutbox(ctx.scopeKey);
    let pushed = 0;
    const conflicts: SyncConflictInfo[] = [];
    const errors: string[] = [];

    for (const item of items) {
      // Strictly never flush an entry belonging to another node/workspace scope
      if (item.scopeKey && item.scopeKey !== ctx.scopeKey) continue;
      const ws = remoteRoot(item.workspaceRoot, ctx.workspaceRoot);

      try {
        if (item.op === 'delete') {
          await ctx.remote.deleteFile(item.path, {
            expectedSha256: item.baseSha256 || undefined,
            workspaceRoot: ws,
          });
          await localWorkspace.ackOutboxRevision(item.path, item.revisionId, 'delete', '', ctx.scopeKey, ws);
          this.clearScopeConflict(ctx.scopeKey, item.path);
          pushed++;
          continue;
        }

        const isCreate = item.op === 'create';
        const res = await ctx.remote.saveFile(item.path, item.content, item.reason || 'outbox-sync', {
          expectedSha256: isCreate ? undefined : (item.baseSha256 || undefined),
          workspaceRoot: ws,
          createOnly: isCreate,
        });
        if (item.meta) {
          await ctx.remote.saveMeta(item.path, item.meta, { workspaceRoot: ws }).catch(() => {});
        }
        // Only remove if no newer edit superseded `item.revisionId` while the upload was in flight!
        await localWorkspace.ackOutboxRevision(item.path, item.revisionId, item.op, res.sha256, ctx.scopeKey, ws);
        this.clearScopeConflict(ctx.scopeKey, item.path);
        pushed++;
      } catch (err) {
        const ae = err as ApiError;
        if (ae.status === 409) {
          const info: SyncConflictInfo = {
            path: item.path,
            kind:
              item.op === 'delete'
                ? 'delete-modified'
                : item.op === 'create' || ae.code === 'file_exists'
                ? 'create-exists'
                : 'modify',
            scopeKey: ctx.scopeKey,
            localSha256: item.op === 'delete' ? '' : (await localWorkspace.readFile(item.path, ctx.scopeKey))?.sha256 || item.localSha256,
            remoteSha256: ae.currentSha256 || '',
            baseSha256: item.baseSha256,
            remoteMtime: ae.mtime,
            localContent: item.content,
          };
          conflicts.push(info);
          this.setScopeConflict(ctx.scopeKey, info);
        } else if (ae.status === 401) {
          errors.push('登录已过期，已自动退出，请重新登录');
          this.onStateChanged?.();
          return { pushed, conflicts, errors };
        } else if (isNetworkFailure(err)) {
          errors.push(`网络中断，保留 ${item.path} 待重连补传`);
          break;
        } else {
          errors.push(`${item.path}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    // Flush scoped sidecar metadata queue (.tympproj.json: lyric drafts, mixer, view prefs)
    const metaItems: SyncMetaOutboxItem[] = await localWorkspace.getMetaOutbox(ctx.scopeKey);
    const activeFileOutbox = await localWorkspace.getOutbox(ctx.scopeKey);
    const deletedPaths = new Set(activeFileOutbox.filter((x) => x.op === 'delete').map((x) => x.path));
    const conflictPaths = new Set(conflicts.map((c) => c.path));

    for (const mi of metaItems) {
      if (mi.scopeKey && mi.scopeKey !== ctx.scopeKey) continue;
      if (deletedPaths.has(mi.path) || conflictPaths.has(mi.path)) continue;
      const ws = remoteRoot(mi.workspaceRoot, ctx.workspaceRoot);
      try {
        await ctx.remote.saveMeta(mi.path, mi.meta, { workspaceRoot: ws });
        await localWorkspace.ackMetaOutboxRevision(mi.path, mi.revisionId, mi.metaSha256, ctx.scopeKey);
        pushed++;
      } catch (err) {
        if ((err as ApiError)?.status === 401) {
          errors.push('登录已过期，已自动退出，请重新登录');
          break;
        }
        if (isNetworkFailure(err)) {
          errors.push(`网络中断，保留 ${mi.path} 侧车元数据待补传`);
          break;
        }
        errors.push(`${mi.path} 元数据同步失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    this.onStateChanged?.();
    return { pushed, conflicts, errors };
  }

  /** Performs full bidirectional SHA-256 incremental sync using `GET /api/v1/sync/manifest`. */
  public async syncNow(): Promise<SyncSummary> {
    const ctx = await this.pinContext();
    if (this.syncingScopes.has(ctx.scopeKey)) {
      return {
        pushed: 0,
        pulled: 0,
        queued: await localWorkspace.getPendingCount(ctx.scopeKey),
        conflicts: this.getConflicts(ctx.scopeKey),
        errors: [],
        syncedAt: new Date().toISOString(),
      };
    }
    this.syncingScopes.add(ctx.scopeKey);
    try {
      const net = await getNetworkStatus();
      if (!net.connected) {
        return {
          pushed: 0,
          pulled: 0,
          queued: await localWorkspace.getPendingCount(ctx.scopeKey),
          conflicts: this.getConflicts(ctx.scopeKey),
          errors: ['当前处于离线状态，已保留本地待同步队列'],
          syncedAt: new Date().toISOString(),
        };
      }

      const manifest = await ctx.remote.syncManifest();
      const wsRoot = ctx.workspaceRoot || manifest.workspaceRoot || undefined;
      const boundCtx: PinnedContext = { ...ctx, workspaceRoot: wsRoot };

      const ob = await this.flushOutbox(boundCtx);
      let pulled = 0;
      const errors = [...ob.errors];
      const conflicts = [...ob.conflicts];

      // Refresh manifest after flushing only if we pushed something, or reuse & map meta SHAs
      const freshManifest = ob.pushed > 0 ? await ctx.remote.syncManifest().catch(() => manifest) : manifest;
      const metaShaByScore = new Map<string, string>();
      for (const e of freshManifest.entries) {
        if (e.path.toLowerCase().endsWith('.tympproj.json')) {
          metaShaByScore.set(normalizeRelPath(e.path.slice(0, -'.tympproj.json'.length)), e.sha256);
        }
      }

      const [idx, curOutbox, curMetaOutbox] = await Promise.all([
        localWorkspace.getSyncIndex(ctx.scopeKey),
        localWorkspace.getOutbox(ctx.scopeKey),
        localWorkspace.getMetaOutbox(ctx.scopeKey),
      ]);
      const pendingSet = new Set(curOutbox.map((x) => x.path));
      const pendingMetaSet = new Set(curMetaOutbox.map((x) => x.path));

      for (const re of freshManifest.entries) {
        const norm = normalizeRelPath(re.path);
        if (!norm.toLowerCase().endsWith('.tymp')) continue;
        // Skip anything with an unconfirmed local save, create, or DELETE tombstone!
        if (pendingSet.has(norm)) continue;

        const localRec = await localWorkspace.readFile(norm, ctx.scopeKey);
        const srec = idx[norm];
        const remoteMetaSha = metaShaByScore.get(norm) || '';

        if (!localRec) {
          // New remote file -> pull down
          try {
            const opened = await ctx.remote.openFileRaw(norm).catch(() => ctx.remote.openFile(norm));
            const latestBox = await localWorkspace.getOutbox(ctx.scopeKey);
            if (latestBox.some((x) => x.path === norm)) continue;
            await localWorkspace.writeFile(norm, opened.content, 'sync-pull', false, ctx.scopeKey);
            let metaFields: Partial<SyncSummary> & { baseMetaSha256?: string; localMetaSha256?: string; remoteMetaSha256?: string } = {};
            if (opened.meta && !pendingMetaSet.has(norm)) {
              const wm = await localWorkspace.writeMeta(norm, opened.meta, ctx.scopeKey);
              metaFields = {
                baseMetaSha256: remoteMetaSha || wm.sha256,
                localMetaSha256: remoteMetaSha || wm.sha256,
                remoteMetaSha256: remoteMetaSha || wm.sha256,
              };
            }
            await localWorkspace.setSyncRecord(
              {
                path: norm,
                scopeKey: ctx.scopeKey,
                workspaceRoot: wsRoot,
                baseSha256: opened.sha256,
                localSha256: opened.sha256,
                remoteSha256: opened.sha256,
                baseMetaSha256: metaFields.baseMetaSha256,
                localMetaSha256: metaFields.localMetaSha256,
                remoteMetaSha256: metaFields.remoteMetaSha256,
                updatedAt: new Date().toISOString(),
              },
              ctx.scopeKey
            );
            pulled++;
          } catch (e) {
            errors.push(`拉取 ${norm} 失败: ${e instanceof Error ? e.message : String(e)}`);
          }
          continue;
        }

        if (localRec.sha256 === re.sha256) {
          // Score body matches — check whether remote sidecar metadata changed (while respecting pending local meta!).
          let metaFields: { baseMetaSha256?: string; localMetaSha256?: string; remoteMetaSha256?: string } = {};
          if (remoteMetaSha && !pendingMetaSet.has(norm) && srec?.remoteMetaSha256 !== remoteMetaSha) {
            try {
              const opened = await ctx.remote.openFileRaw(norm).catch(() => ctx.remote.openFile(norm));
              const latestMeta = await localWorkspace.getMetaOutbox(ctx.scopeKey);
              if (opened.meta && !latestMeta.some((x) => x.path === norm)) {
                await localWorkspace.writeMeta(norm, opened.meta, ctx.scopeKey);
                metaFields = {
                  baseMetaSha256: remoteMetaSha,
                  localMetaSha256: remoteMetaSha,
                  remoteMetaSha256: remoteMetaSha,
                };
              }
            } catch { /* non-fatal meta refresh */ }
          }
          if (!srec || srec.baseSha256 !== re.sha256 || metaFields.remoteMetaSha256) {
            await localWorkspace.setSyncRecord(
              {
                path: norm,
                scopeKey: ctx.scopeKey,
                workspaceRoot: wsRoot,
                baseSha256: re.sha256,
                localSha256: re.sha256,
                remoteSha256: re.sha256,
                ...metaFields,
                updatedAt: new Date().toISOString(),
              },
              ctx.scopeKey
            );
          }
          continue;
        }

        const base = srec?.baseSha256 || '';
        if (base && localRec.sha256 === base) {
          // Remote advanced cleanly -> pull (preserving any unsynced local sidecar meta!)
          try {
            const opened = await ctx.remote.openFileRaw(norm).catch(() => ctx.remote.openFile(norm));
            const [latestBox, latestMeta] = await Promise.all([
              localWorkspace.getOutbox(ctx.scopeKey),
              localWorkspace.getMetaOutbox(ctx.scopeKey),
            ]);
            if (latestBox.some((x) => x.path === norm)) continue;
            await localWorkspace.writeFile(norm, opened.content, 'sync-pull', true, ctx.scopeKey);
            let metaFields: { baseMetaSha256?: string; localMetaSha256?: string; remoteMetaSha256?: string } = {};
            if (opened.meta && !latestMeta.some((x) => x.path === norm)) {
              const wm = await localWorkspace.writeMeta(norm, opened.meta, ctx.scopeKey);
              metaFields = {
                baseMetaSha256: remoteMetaSha || wm.sha256,
                localMetaSha256: remoteMetaSha || wm.sha256,
                remoteMetaSha256: remoteMetaSha || wm.sha256,
              };
            }
            await localWorkspace.setSyncRecord(
              {
                path: norm,
                scopeKey: ctx.scopeKey,
                workspaceRoot: wsRoot,
                baseSha256: opened.sha256,
                localSha256: opened.sha256,
                remoteSha256: opened.sha256,
                ...metaFields,
                updatedAt: new Date().toISOString(),
              },
              ctx.scopeKey
            );
            pulled++;
          } catch (e) {
            errors.push(`更新 ${norm} 失败: ${e instanceof Error ? e.message : String(e)}`);
          }
        } else if (base && re.sha256 === base) {
          // Local advanced cleanly -> push
          try {
            const res = await ctx.remote.saveFile(norm, localRec.content, 'sync-push', {
              expectedSha256: base,
              workspaceRoot: wsRoot,
            });
            await localWorkspace.setSyncRecord(
              {
                path: norm,
                scopeKey: ctx.scopeKey,
                workspaceRoot: wsRoot,
                baseSha256: res.sha256,
                localSha256: res.sha256,
                remoteSha256: res.sha256,
                updatedAt: new Date().toISOString(),
              },
              ctx.scopeKey
            );
            ob.pushed++;
          } catch (e) {
            errors.push(`推送 ${norm} 失败: ${e instanceof Error ? e.message : String(e)}`);
          }
        } else {
          // Diverged on both sides -> surface 3-way conflict!
          const ci: SyncConflictInfo = {
            path: norm,
            kind: base ? 'modify' : 'create-exists',
            scopeKey: ctx.scopeKey,
            localSha256: localRec.sha256,
            remoteSha256: re.sha256,
            baseSha256: base,
            remoteMtime: re.mtime,
            localContent: localRec.content,
          };
          conflicts.push(ci);
          this.setScopeConflict(ctx.scopeKey, ci);
        }
      }

      this.onStateChanged?.();
      return {
        pushed: ob.pushed,
        pulled,
        queued: await localWorkspace.getPendingCount(ctx.scopeKey),
        conflicts,
        errors,
        syncedAt: new Date().toISOString(),
      };
    } finally {
      this.syncingScopes.delete(ctx.scopeKey);
    }
  }

  /** Resolves a sync conflict with 3-way choice: keep phone version, adopt server version, or fork a conflict copy. */
  public async resolveConflict(
    path: string,
    choice: 'keep-local' | 'use-remote' | 'save-copy'
  ): Promise<{ conflictCopyPath?: string; content: string; sha256: string }> {
    const ctx = await this.pinContext();
    const norm = normalizeRelPath(path);
    const conflict = this.getConflicts(ctx.scopeKey).find((c) => c.path === norm);
    const localRec = await localWorkspace.readFile(norm, ctx.scopeKey);

    if (choice === 'keep-local') {
      if (conflict?.kind === 'delete-modified' && !localRec) {
        await ctx.remote.deleteFile(norm, { workspaceRoot: ctx.workspaceRoot });
        await localWorkspace.removeOutbox(norm, ctx.scopeKey);
        await localWorkspace.removeMetaOutbox(norm, ctx.scopeKey);
        await localWorkspace.deleteSyncRecord(norm, ctx.scopeKey);
        this.clearScopeConflict(ctx.scopeKey, norm);
        this.onStateChanged?.();
        return { content: '', sha256: '' };
      }
      if (!localRec) throw new Error(`本地文件不存在: ${norm}`);
      const pushed = await ctx.remote.saveFile(norm, localRec.content, 'conflict-keep-local', {
        force: true,
        workspaceRoot: ctx.workspaceRoot,
      });
      await localWorkspace.removeOutbox(norm, ctx.scopeKey);
      this.clearScopeConflict(ctx.scopeKey, norm);
      await localWorkspace.setSyncRecord(
        {
          path: norm,
          scopeKey: ctx.scopeKey,
          workspaceRoot: ctx.workspaceRoot,
          baseSha256: pushed.sha256,
          localSha256: pushed.sha256,
          remoteSha256: pushed.sha256,
          updatedAt: new Date().toISOString(),
        },
        ctx.scopeKey
      );
      this.onStateChanged?.();
      return { content: localRec.content, sha256: pushed.sha256 };
    }

    const remoteRes = await ctx.remote.openFileRaw(norm).catch(() => ctx.remote.openFile(norm));
    if (choice === 'save-copy') {
      if (!localRec) throw new Error(`本地文件不存在: ${norm}`);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const copyPath = norm.replace(/(\.[^.]+)?$/, `.conflict-${stamp}$1`);
      await localWorkspace.writeFile(copyPath, localRec.content, 'conflict-copy', false, ctx.scopeKey);
      try {
        const cp = await ctx.remote.saveFile(copyPath, localRec.content, 'conflict-copy', {
          createOnly: true,
          workspaceRoot: ctx.workspaceRoot,
        });
        await localWorkspace.setSyncRecord(
          {
            path: copyPath,
            scopeKey: ctx.scopeKey,
            workspaceRoot: ctx.workspaceRoot,
            baseSha256: cp.sha256,
            localSha256: cp.sha256,
            remoteSha256: cp.sha256,
            updatedAt: new Date().toISOString(),
          },
          ctx.scopeKey
        );
      } catch {
        await localWorkspace.enqueueOutbox(
          {
            path: copyPath,
            op: 'create',
            content: localRec.content,
            localSha256: localRec.sha256,
            baseSha256: '',
            reason: 'conflict-copy',
            workspaceRoot: ctx.workspaceRoot,
          },
          ctx.scopeKey
        );
      }
      await localWorkspace.writeFile(norm, remoteRes.content, 'conflict-use-remote', true, ctx.scopeKey);
      if (remoteRes.meta) await localWorkspace.writeMeta(norm, remoteRes.meta, ctx.scopeKey);
      await localWorkspace.removeOutbox(norm, ctx.scopeKey);
      this.clearScopeConflict(ctx.scopeKey, norm);
      await localWorkspace.setSyncRecord(
        {
          path: norm,
          scopeKey: ctx.scopeKey,
          workspaceRoot: ctx.workspaceRoot,
          baseSha256: remoteRes.sha256,
          localSha256: remoteRes.sha256,
          remoteSha256: remoteRes.sha256,
          updatedAt: new Date().toISOString(),
        },
        ctx.scopeKey
      );
      this.onStateChanged?.();
      return { conflictCopyPath: copyPath, content: remoteRes.content, sha256: remoteRes.sha256 };
    }

    // use-remote
    await localWorkspace.writeFile(norm, remoteRes.content, 'conflict-use-remote', true, ctx.scopeKey);
    if (remoteRes.meta) await localWorkspace.writeMeta(norm, remoteRes.meta, ctx.scopeKey);
    await localWorkspace.removeOutbox(norm, ctx.scopeKey);
    await localWorkspace.removeMetaOutbox(norm, ctx.scopeKey);
    this.clearScopeConflict(ctx.scopeKey, norm);
    await localWorkspace.setSyncRecord(
      {
        path: norm,
        scopeKey: ctx.scopeKey,
        workspaceRoot: ctx.workspaceRoot,
        baseSha256: remoteRes.sha256,
        localSha256: remoteRes.sha256,
        remoteSha256: remoteRes.sha256,
        updatedAt: new Date().toISOString(),
      },
      ctx.scopeKey
    );
    this.onStateChanged?.();
    return { content: remoteRes.content, sha256: remoteRes.sha256 };
  }

  public async deleteFile(path: string, opts?: { expectedSha256?: string; workspaceRoot?: string }) {
    const ctx = await this.pinContext();
    const norm = normalizeRelPath(path);
    const ws = remoteRoot(opts?.workspaceRoot, ctx.workspaceRoot);
    const syncIdx = await localWorkspace.getSyncIndex(ctx.scopeKey);
    const baseSha = opts?.expectedSha256 || syncIdx[norm]?.baseSha256 || syncIdx[norm]?.remoteSha256 || '';

    await this.local.deleteFile(norm, undefined, ctx.scopeKey);
    await localWorkspace.removeMetaOutbox(norm, ctx.scopeKey);

    // Enqueue a delete tombstone first; if it cancels an unpushed local `create`, we're done!
    const tombstone = await localWorkspace.enqueueOutbox(
      {
        path: norm,
        op: 'delete',
        content: '',
        localSha256: '',
        baseSha256: baseSha,
        reason: 'delete',
        workspaceRoot: ws,
      },
      ctx.scopeKey
    );
    if (!tombstone) {
      await localWorkspace.deleteSyncRecord(norm, ctx.scopeKey);
      this.clearScopeConflict(ctx.scopeKey, norm);
      this.onStateChanged?.();
      return { ok: true, queued: false };
    }

    const net = await getNetworkStatus();
    if (!net.connected) {
      this.onStateChanged?.();
      return { ok: true, queued: true };
    }

    try {
      const r = await ctx.remote.deleteFile(norm, {
        expectedSha256: tombstone.baseSha256 || undefined,
        workspaceRoot: ws,
      });
      await localWorkspace.ackOutboxRevision(norm, tombstone.revisionId, 'delete', '', ctx.scopeKey, ws);
      this.clearScopeConflict(ctx.scopeKey, norm);
      this.onStateChanged?.();
      return { ok: true, alreadyDeleted: r.alreadyDeleted, queued: false };
    } catch (err) {
      const ae = err as ApiError;
      if (ae.status === 409) {
        this.setScopeConflict(ctx.scopeKey, {
          path: norm,
          kind: 'delete-modified',
          scopeKey: ctx.scopeKey,
          localSha256: '',
          remoteSha256: ae.currentSha256 || '',
          baseSha256: tombstone.baseSha256,
          remoteMtime: ae.mtime,
          localContent: '',
        });
        this.onStateChanged?.();
        throw err;
      }
      if (isNetworkFailure(err)) {
        this.onStateChanged?.();
        return { ok: true, queued: true };
      }
      throw err;
    }
  }

  public async createScore(path: string, spec: Record<string, unknown>) {
    const ctx = await this.pinContext();
    const res = await this.local.createScore(path, spec, ctx.scopeKey);
    const queued = await localWorkspace.enqueueOutbox(
      {
        path: res.path,
        op: 'create',
        content: res.content,
        localSha256: res.sha256,
        baseSha256: '',
        reason: 'new',
        workspaceRoot: ctx.workspaceRoot,
      },
      ctx.scopeKey
    );
    const rev = queued?.revisionId ?? '';

    const net = await getNetworkStatus();
    if (!net.connected) {
      this.onStateChanged?.();
      return res;
    }

    try {
      // Atomic create-only (`If-None-Match: *`) — NEVER overwrites an existing remote original!
      const pushed = await ctx.remote.saveFile(res.path, res.content, 'new', {
        createOnly: true,
        workspaceRoot: ctx.workspaceRoot,
      });
      await localWorkspace.ackOutboxRevision(res.path, rev, 'create', pushed.sha256, ctx.scopeKey, ctx.workspaceRoot);
      this.clearScopeConflict(ctx.scopeKey, res.path);
      this.onStateChanged?.();
      return res;
    } catch (err) {
      const ae = err as ApiError;
      if (ae.status === 409) {
        // Keep local draft intact & surface explicit conflict so user can rename or confirm overwrite!
        this.setScopeConflict(ctx.scopeKey, {
          path: res.path,
          kind: 'create-exists',
          scopeKey: ctx.scopeKey,
          localSha256: res.sha256,
          remoteSha256: ae.currentSha256 || '',
          baseSha256: '',
          remoteMtime: ae.mtime,
          localContent: res.content,
        });
        this.onStateChanged?.();
        const conflictErr = new Error(
          `服务器已存在同名文件 "${res.path}"，已保护服务器原稿并保留本地新稿；请改名另存或在同步冲突面板中明确确认覆盖`
        ) as ApiError;
        conflictErr.status = 409;
        conflictErr.code = 'file_exists';
        conflictErr.currentSha256 = ae.currentSha256;
        conflictErr.mtime = ae.mtime;
        throw conflictErr;
      }
      if (isNetworkFailure(err)) {
        this.onStateChanged?.();
        return res;
      }
      throw err;
    }
  }

  public async saveMeta(path: string, meta: ProjectMeta, opts?: { workspaceRoot?: string; keepalive?: boolean }) {
    const ctx = await this.pinContext();
    const norm = normalizeRelPath(path);
    const ws = remoteRoot(opts?.workspaceRoot, ctx.workspaceRoot);
    const saved = await localWorkspace.writeMeta(norm, meta, ctx.scopeKey);
    const syncIdx = await localWorkspace.getSyncIndex(ctx.scopeKey);
    const queued = await localWorkspace.enqueueMetaOutbox(
      {
        path: norm,
        meta,
        metaSha256: saved.sha256,
        baseMetaSha256: syncIdx[norm]?.baseMetaSha256 || '',
        workspaceRoot: ws,
      },
      ctx.scopeKey
    );

    const net = await getNetworkStatus();
    if (!net.connected) {
      this.onStateChanged?.();
      return { ok: true };
    }

    try {
      await ctx.remote.saveMeta(norm, meta, { ...opts, workspaceRoot: ws });
      await localWorkspace.ackMetaOutboxRevision(norm, queued.revisionId, saved.sha256, ctx.scopeKey);
      this.onStateChanged?.();
    } catch {
      // Retain queued sidecar revision for replay on reconnect / syncNow!
      this.onStateChanged?.();
    }
    return { ok: true };
  }

  public async listSnapshots(path: string) {
    const ctx = await this.pinContext();
    try {
      const remoteSnaps = await ctx.remote.listSnapshots(path);
      if (remoteSnaps.length > 0) return remoteSnaps;
    } catch { /* fallback to local snapshots */ }
    return this.local.listSnapshots(path, ctx.scopeKey);
  }

  public async readSnapshot(path: string, snapId: string) {
    const ctx = await this.pinContext();
    try {
      return await this.local.readSnapshot(path, snapId, ctx.scopeKey);
    } catch {
      return ctx.remote.readSnapshot(path, snapId);
    }
  }

  public async restoreSnapshot(path: string, snapId: string) {
    const ctx = await this.pinContext();
    const localSnaps = await this.local.listSnapshots(path, ctx.scopeKey);
    if (localSnaps.some((s) => s.id === snapId)) {
      const r = await this.local.restoreSnapshot(path, snapId, ctx.scopeKey);
      await this.saveFileWithContext(ctx, path, r.content, 'restore', { force: true }).catch(() => {});
      return r;
    }
    const r = await ctx.remote.restoreSnapshot(path, snapId);
    await localWorkspace.writeFile(r.path, r.content, 'restore', true, ctx.scopeKey);
    return r;
  }

  // Always prefer 0ms local C99 WASM for editing, tools, and Jianpu preview!
  public parseAST(content: string, noLyrics = false) {
    return this.local.parseAST(content, noLyrics).catch(() => this.remote.parseAST(content, noLyrics));
  }

  public runTool(content: string, subcmd: string, args: string[] = []) {
    return this.local.runTool(content, subcmd, args).catch(() => this.remote.runTool(content, subcmd, args));
  }

  public renderJianpu(
    content: string,
    options: { workIdx?: number; voiceIndices?: number[]; measuresPerRow?: number; showChords?: boolean; showLyrics?: boolean }
  ) {
    return this.local.renderJianpu(content, options).catch(() => this.remote.renderJianpu(content, options));
  }

  public async exportToWorkspace(srcPath: string, content: string, request: Record<string, unknown>) {
    try {
      return await this.remote.exportToWorkspace(srcPath, content, request);
    } catch (e) {
      if (this.local.canExportOffline(String(request.format || 'tymp'))) {
        return this.local.exportToWorkspace(srcPath, content, request);
      }
      throw e;
    }
  }

  public async exportDownload(srcPath: string, content: string, request: Record<string, unknown>, fallbackName: string) {
    const fmt = String(request.format || 'tymp');
    if (this.local.canExportOffline(fmt)) {
      return this.local.exportDownload(srcPath, content, request, fallbackName);
    }
    return this.remote.exportDownload(srcPath, content, request, fallbackName);
  }

  public async exportMusicXMLText(content: string, workIdx = 0): Promise<string> {
    try {
      return await this.local.exportMusicXMLText(content, workIdx);
    } catch {
      return this.remote.exportMusicXMLText(content, workIdx);
    }
  }

  public async importUpload(
    file: File,
    targetPath = '',
    parts = '',
    svpOptions?: import('../import/svpToTymp').SvpImportOptions
  ) {
    const ctx = await this.pinContext();
    const low = file.name.toLowerCase();
    if (low.endsWith('.mid') || low.endsWith('.midi') || low.endsWith('.mscz') || low.endsWith('.mscx')) {
      const r = await ctx.remote.importUpload(file, targetPath, parts);
      await localWorkspace.writeFile(r.file.path, r.file.content, 'import', false, ctx.scopeKey);
      await localWorkspace.setSyncRecord(
        {
          path: r.file.path,
          scopeKey: ctx.scopeKey,
          workspaceRoot: ctx.workspaceRoot,
          baseSha256: r.file.sha256,
          localSha256: r.file.sha256,
          remoteSha256: r.file.sha256,
          updatedAt: new Date().toISOString(),
        },
        ctx.scopeKey
      );
      return r;
    }
    const r = svpOptions
      ? await this.local.importUpload(file, targetPath, parts, ctx.scopeKey, svpOptions)
      : await this.local.importUpload(file, targetPath, parts, ctx.scopeKey);
    await this.saveFileWithContext(ctx, r.file.path, r.file.content, 'import', { createOnly: true }).catch(() => {});
    return r;
  }

  // Remote-only host tool proxies (SV2 Live Bridge + Antigravity AI)
  public sv2Instances() { return this.remote.sv2Instances(); }
  public sv2Prepare(body: Parameters<StudioBackend['sv2Prepare']>[0]) { return this.remote.sv2Prepare(body); }
  public sv2Confirm(confirmToken: string) { return this.remote.sv2Confirm(confirmToken); }
  public aiStatus() { return this.remote.aiStatus().catch(() => this.local.aiStatus()); }
  public aiModels(refresh = false) { return this.remote.aiModels(refresh).catch(() => this.local.aiModels()); }
  public aiElevate(secret: string, ttlMinutes = 60) { return this.remote.aiElevate(secret, ttlMinutes); }
  public aiChat(req: Parameters<StudioBackend['aiChat']>[0]) { return this.remote.aiChat(req); }
  public aiKill(turnId: string) { return this.remote.aiKill(turnId); }
  public aiAcceptProposal(id: string) { return this.remote.aiAcceptProposal(id); }
  public aiRejectProposal(id: string) { return this.remote.aiRejectProposal(id); }
  public aiRollbackTurn(turnId: string) { return this.remote.aiRollbackTurn(turnId); }
  public aiGetArtifact(id: string) { return this.remote.aiGetArtifact(id); }
  public aiOpenArtifactExternal(id: string) { return this.remote.aiOpenArtifactExternal(id); }

  public subscribeEvents(handlers: EventHandlers): () => void {
    let disposed = false;
    const unsubWs = this.remote.subscribeEvents({
      onAi: (ev) => { if (!disposed) handlers.onAi?.(ev); },
      onWorkspaceChanged: (info) => { if (!disposed) handlers.onWorkspaceChanged?.(info); },
      onFileChanged: (info) => { if (!disposed) handlers.onFileChanged?.(info); },
    });
    const unsubNet = subscribeNetworkStatus((status) => {
      if (disposed) return;
      if (status.connected) {
        void this.flushOutbox().catch(() => {});
      }
      this.onStateChanged?.();
    });
    return () => {
      disposed = true;
      unsubWs();
      unsubNet();
    };
  }
}
