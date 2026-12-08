/**
 * HybridSyncBackend — First-class Offline + Online Dual-Mode Engine (Decision B):
 *   - AST parsing, tympTools, Jianpu SVG, SMF MIDI, MusicXML, pure C99 `.svp` v196:
 *     ALWAYS run locally in `tymp-core.wasm` Worker (0ms lag, zero 3 MB uploads per keystroke!).
 *   - Files: cached locally in `LocalWorkspaceStore` + SHA-256 incremental bidirectional sync
 *     with `tymp-studio-server` (`/api/v1/sync/manifest` + `If-Match` `409 Conflict` guard).
 *   - Offline edits: automatically queued into `syncOutbox` and replayed in order on reconnect!
 *   - AI (`agy`), MuseScore 4 (`.mscz`/PDF/WAV/MP3 & `.mscz`/`.mid` import), SV2 Bridge:
 *     proxied seamlessly to the active paired `--serve` server!
 */
import { getNetworkStatus, subscribeNetworkStatus } from '../platform/mobileBridge';
import { localWorkspace, normalizeRelPath, type SyncOutboxItem } from '../storage/opfsStore';
import type {
  ApiError,
  EventHandlers,
  StudioBackend,
  SyncConflictInfo,
  SyncSummary,
} from './backend';
import { LocalWasmBackend } from './localWasmBackend';
import { RemoteDirectBackend } from './remoteDirectBackend';
import type { FileReadResult, ProjectMeta, SystemInfo, WorkspaceEntry } from './types';

function isNetworkFailure(err: unknown): boolean {
  if (!err) return false;
  const apiErr = err as ApiError;
  if (typeof apiErr.status === 'number') return apiErr.status >= 502 && apiErr.status <= 504;
  const msg = err instanceof Error ? err.message : String(err);
  return /failed to fetch|networkerror|load failed|abort|timeout|offline|ecconn/i.test(msg);
}

export class HybridSyncBackend implements StudioBackend {
  public readonly kind = 'hybrid' as const;
  private syncing = false;
  private onStateChanged?: () => void;
  private conflicts: SyncConflictInfo[] = [];

  constructor(
    private readonly local: LocalWasmBackend,
    private readonly remote: RemoteDirectBackend,
    onStateChanged?: () => void
  ) {
    this.onStateChanged = onStateChanged;
  }

  public getConflicts(): SyncConflictInfo[] {
    return this.conflicts.slice();
  }

  public async getPendingCount(): Promise<number> {
    return (await localWorkspace.getOutbox()).length;
  }

  public soundFontRequest() {
    return this.remote.soundFontRequest();
  }

  public async authStatus() {
    try {
      return await this.remote.authStatus();
    } catch {
      return this.local.authStatus();
    }
  }

  public login(secret: string) {
    return this.remote.login(secret);
  }

  public async logout() {
    try {
      return await this.remote.logout();
    } catch {
      return { ok: true };
    }
  }

  public async systemInfo(): Promise<SystemInfo> {
    try {
      const info = await this.remote.systemInfo();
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
    const localList = await this.local.listFiles(dir);
    try {
      const remoteList = await this.remote.listFiles(dir);
      const byPath = new Map<string, WorkspaceEntry>();
      for (const e of localList) byPath.set(e.path, e);
      for (const e of remoteList) byPath.set(e.path, e);
      return [...byPath.values()].sort((a, b) =>
        a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name)
      );
    } catch {
      return localList;
    }
  }

  public async openFile(path: string): Promise<FileReadResult> {
    const norm = normalizeRelPath(path);
    const outbox = await localWorkspace.getOutbox();
    const hasPendingLocal = outbox.some((x) => x.path === norm);
    const localRec = await localWorkspace.readFile(norm);

    if (!hasPendingLocal) {
      try {
        const net = await getNetworkStatus();
        if (net.connected) {
          const remoteRes = await this.remote.openFile(norm);
          await localWorkspace.writeFile(norm, remoteRes.content, 'sync-pull', Boolean(localRec && localRec.content !== remoteRes.content));
          if (remoteRes.meta) await localWorkspace.writeMeta(norm, remoteRes.meta);
          await localWorkspace.setSyncRecord({
            path: norm,
            baseSha256: remoteRes.sha256,
            localSha256: remoteRes.sha256,
            remoteSha256: remoteRes.sha256,
            updatedAt: new Date().toISOString(),
          });
          // Parse locally via WASM for consistent instant cache (fallback to remote AST)
          const ast = await this.local.parseAST(remoteRes.content, false).catch(() => remoteRes.ast);
          return { ...remoteRes, ast };
        }
      } catch {
        // Offline or transient failure — seamlessly serve cached local file!
      }
    }
    return this.local.openFile(norm);
  }

  public async saveFile(
    path: string,
    content: string,
    reason = 'save',
    opts?: { expectedSha256?: string; workspaceRoot?: string; force?: boolean }
  ): Promise<{ ok: boolean; sha256: string; queued?: boolean }> {
    const norm = normalizeRelPath(path);
    // 1. Always persist locally first so no keystroke is ever lost!
    const localSaved = await localWorkspace.writeFile(norm, content, reason, true);
    const syncIdx = await localWorkspace.getSyncIndex();
    const baseSha = opts?.force ? '' : opts?.expectedSha256 || syncIdx[norm]?.baseSha256 || '';

    const net = await getNetworkStatus();
    if (!net.connected) {
      await localWorkspace.enqueueOutbox({ path: norm, content, baseSha256: baseSha, reason });
      await localWorkspace.setSyncRecord({
        path: norm,
        baseSha256: baseSha,
        localSha256: localSaved.sha256,
        remoteSha256: syncIdx[norm]?.remoteSha256 || baseSha,
        updatedAt: new Date().toISOString(),
      });
      this.onStateChanged?.();
      return { ok: true, sha256: localSaved.sha256, queued: true };
    }

    try {
      const pushed = await this.remote.saveFile(norm, content, reason, {
        expectedSha256: baseSha || undefined,
        force: opts?.force,
      });
      await localWorkspace.removeOutbox(norm);
      this.conflicts = this.conflicts.filter((c) => c.path !== norm);
      await localWorkspace.setSyncRecord({
        path: norm,
        baseSha256: pushed.sha256,
        localSha256: localSaved.sha256,
        remoteSha256: pushed.sha256,
        updatedAt: new Date().toISOString(),
      });
      this.onStateChanged?.();
      return { ok: true, sha256: pushed.sha256, queued: false };
    } catch (err) {
      const ae = err as ApiError;
      if (ae.status === 409) {
        // Record conflict so user gets 3-way resolution dialog (keep local / use remote / save copy)
        this.conflicts = [
          ...this.conflicts.filter((c) => c.path !== norm),
          {
            path: norm,
            localSha256: localSaved.sha256,
            remoteSha256: ae.currentSha256 || '',
            baseSha256: baseSha,
            remoteMtime: ae.mtime,
            localContent: content,
          },
        ];
        this.onStateChanged?.();
        throw err;
      }
      if (isNetworkFailure(err)) {
        await localWorkspace.enqueueOutbox({ path: norm, content, baseSha256: baseSha, reason });
        this.onStateChanged?.();
        return { ok: true, sha256: localSaved.sha256, queued: true };
      }
      throw err;
    }
  }

  public async flushOutbox(): Promise<{ pushed: number; conflicts: SyncConflictInfo[]; errors: string[] }> {
    const items: SyncOutboxItem[] = await localWorkspace.getOutbox();
    let pushed = 0;
    const conflicts: SyncConflictInfo[] = [];
    const errors: string[] = [];

    for (const item of items) {
      try {
        const res = await this.remote.saveFile(item.path, item.content, item.reason || 'outbox-sync', {
          expectedSha256: item.baseSha256 || undefined,
        });
        if (item.meta) {
          await this.remote.saveMeta(item.path, item.meta).catch(() => {});
        }
        await localWorkspace.removeOutbox(item.path);
        await localWorkspace.setSyncRecord({
          path: item.path,
          baseSha256: res.sha256,
          localSha256: res.sha256,
          remoteSha256: res.sha256,
          updatedAt: new Date().toISOString(),
        });
        pushed++;
      } catch (err) {
        const ae = err as ApiError;
        if (ae.status === 409) {
          const info: SyncConflictInfo = {
            path: item.path,
            localSha256: (await localWorkspace.readFile(item.path))?.sha256 || '',
            remoteSha256: ae.currentSha256 || '',
            baseSha256: item.baseSha256,
            remoteMtime: ae.mtime,
            localContent: item.content,
          };
          conflicts.push(info);
          this.conflicts = [...this.conflicts.filter((c) => c.path !== item.path), info];
        } else if (isNetworkFailure(err)) {
          errors.push(`网络中断，保留 ${item.path} 待重连补传`);
          break;
        } else {
          errors.push(`${item.path}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    this.onStateChanged?.();
    return { pushed, conflicts, errors };
  }

  /** Performs full bidirectional SHA-256 incremental sync using `GET /api/v1/sync/manifest`. */
  public async syncNow(): Promise<SyncSummary> {
    if (this.syncing) {
      return {
        pushed: 0,
        pulled: 0,
        queued: await this.getPendingCount(),
        conflicts: this.getConflicts(),
        errors: [],
        syncedAt: new Date().toISOString(),
      };
    }
    this.syncing = true;
    try {
      const net = await getNetworkStatus();
      if (!net.connected) {
        return {
          pushed: 0,
          pulled: 0,
          queued: await this.getPendingCount(),
          conflicts: this.getConflicts(),
          errors: ['当前处于离线状态，已保留本地待同步队列'],
          syncedAt: new Date().toISOString(),
        };
      }
      const ob = await this.flushOutbox();
      let pulled = 0;
      const errors = [...ob.errors];
      const conflicts = [...ob.conflicts];

      const manifest = await this.remote.syncManifest();
      const idx = await localWorkspace.getSyncIndex();
      const pendingSet = new Set((await localWorkspace.getOutbox()).map((x) => x.path));

      for (const re of manifest.entries) {
        if (!re.path.toLowerCase().endsWith('.tymp')) continue;
        if (pendingSet.has(re.path)) continue;
        const localRec = await localWorkspace.readFile(re.path);
        const srec = idx[re.path];

        if (!localRec) {
          // New remote file -> pull down
          try {
            const opened = await this.remote.openFile(re.path);
            await localWorkspace.writeFile(re.path, opened.content, 'sync-pull', false);
            if (opened.meta) await localWorkspace.writeMeta(re.path, opened.meta);
            await localWorkspace.setSyncRecord({
              path: re.path,
              baseSha256: opened.sha256,
              localSha256: opened.sha256,
              remoteSha256: opened.sha256,
              updatedAt: new Date().toISOString(),
            });
            pulled++;
          } catch (e) {
            errors.push(`拉取 ${re.path} 失败: ${e instanceof Error ? e.message : String(e)}`);
          }
          continue;
        }

        if (localRec.sha256 === re.sha256) {
          if (!srec || srec.baseSha256 !== re.sha256) {
            await localWorkspace.setSyncRecord({
              path: re.path,
              baseSha256: re.sha256,
              localSha256: re.sha256,
              remoteSha256: re.sha256,
              updatedAt: new Date().toISOString(),
            });
          }
          continue;
        }

        const base = srec?.baseSha256 || '';
        if (base && localRec.sha256 === base) {
          // Remote advanced cleanly -> pull
          try {
            const opened = await this.remote.openFile(re.path);
            await localWorkspace.writeFile(re.path, opened.content, 'sync-pull', true);
            if (opened.meta) await localWorkspace.writeMeta(re.path, opened.meta);
            await localWorkspace.setSyncRecord({
              path: re.path,
              baseSha256: opened.sha256,
              localSha256: opened.sha256,
              remoteSha256: opened.sha256,
              updatedAt: new Date().toISOString(),
            });
            pulled++;
          } catch (e) {
            errors.push(`更新 ${re.path} 失败: ${e instanceof Error ? e.message : String(e)}`);
          }
        } else if (base && re.sha256 === base) {
          // Local advanced cleanly -> push
          try {
            const res = await this.remote.saveFile(re.path, localRec.content, 'sync-push', { expectedSha256: base });
            await localWorkspace.setSyncRecord({
              path: re.path,
              baseSha256: res.sha256,
              localSha256: res.sha256,
              remoteSha256: res.sha256,
              updatedAt: new Date().toISOString(),
            });
            ob.pushed++;
          } catch (e) {
            errors.push(`推送 ${re.path} 失败: ${e instanceof Error ? e.message : String(e)}`);
          }
        } else {
          // Diverged on both sides -> surface 3-way conflict!
          const ci: SyncConflictInfo = {
            path: re.path,
            localSha256: localRec.sha256,
            remoteSha256: re.sha256,
            baseSha256: base,
            remoteMtime: re.mtime,
            localContent: localRec.content,
          };
          conflicts.push(ci);
          this.conflicts = [...this.conflicts.filter((c) => c.path !== re.path), ci];
        }
      }

      this.onStateChanged?.();
      return {
        pushed: ob.pushed,
        pulled,
        queued: await this.getPendingCount(),
        conflicts,
        errors,
        syncedAt: new Date().toISOString(),
      };
    } finally {
      this.syncing = false;
    }
  }

  /** Resolves a sync conflict with 3-way choice: keep phone version, adopt server version, or fork a conflict copy. */
  public async resolveConflict(
    path: string,
    choice: 'keep-local' | 'use-remote' | 'save-copy'
  ): Promise<{ conflictCopyPath?: string; content: string; sha256: string }> {
    const norm = normalizeRelPath(path);
    const localRec = await localWorkspace.readFile(norm);
    if (choice === 'keep-local') {
      if (!localRec) throw new Error(`本地文件不存在: ${norm}`);
      const res = await this.remote.saveFile(norm, localRec.content, 'conflict-keep-local', { force: true });
      await localWorkspace.removeOutbox(norm);
      this.conflicts = this.conflicts.filter((c) => c.path !== norm);
      await localWorkspace.setSyncRecord({
        path: norm,
        baseSha256: res.sha256,
        localSha256: res.sha256,
        remoteSha256: res.sha256,
        updatedAt: new Date().toISOString(),
      });
      this.onStateChanged?.();
      return { content: localRec.content, sha256: res.sha256 };
    }

    const remoteRes = await this.remote.openFile(norm);
    if (choice === 'save-copy' && localRec) {
      const stamp = new Date().toISOString().replace(/[:.T]/g, '-').slice(0, 19);
      const copyPath = norm.replace(/\.tymp$/i, '') + `_mobile_conflict_${stamp}.tymp`;
      await localWorkspace.writeFile(copyPath, localRec.content, 'conflict-copy', false);
      try {
        await this.remote.saveFile(copyPath, localRec.content, 'conflict-copy', { force: true });
      } catch { /* saved locally at minimum */ }
      await localWorkspace.writeFile(norm, remoteRes.content, 'conflict-use-remote', true);
      await localWorkspace.removeOutbox(norm);
      this.conflicts = this.conflicts.filter((c) => c.path !== norm);
      await localWorkspace.setSyncRecord({
        path: norm,
        baseSha256: remoteRes.sha256,
        localSha256: remoteRes.sha256,
        remoteSha256: remoteRes.sha256,
        updatedAt: new Date().toISOString(),
      });
      this.onStateChanged?.();
      return { conflictCopyPath: copyPath, content: remoteRes.content, sha256: remoteRes.sha256 };
    }

    // use-remote
    await localWorkspace.writeFile(norm, remoteRes.content, 'conflict-use-remote', true);
    if (remoteRes.meta) await localWorkspace.writeMeta(norm, remoteRes.meta);
    await localWorkspace.removeOutbox(norm);
    this.conflicts = this.conflicts.filter((c) => c.path !== norm);
    await localWorkspace.setSyncRecord({
      path: norm,
      baseSha256: remoteRes.sha256,
      localSha256: remoteRes.sha256,
      remoteSha256: remoteRes.sha256,
      updatedAt: new Date().toISOString(),
    });
    this.onStateChanged?.();
    return { content: remoteRes.content, sha256: remoteRes.sha256 };
  }

  public async deleteFile(path: string) {
    await this.local.deleteFile(path);
    await localWorkspace.removeOutbox(path);
    try {
      await this.remote.deleteFile(path);
    } catch { /* remote delete best-effort when offline */ }
    this.onStateChanged?.();
    return { ok: true };
  }

  public async createScore(path: string, spec: Record<string, unknown>) {
    const res = await this.local.createScore(path, spec);
    try {
      const pushed = await this.remote.saveFile(res.path, res.content, 'new', { force: false });
      await localWorkspace.setSyncRecord({
        path: res.path,
        baseSha256: pushed.sha256,
        localSha256: res.sha256,
        remoteSha256: pushed.sha256,
        updatedAt: new Date().toISOString(),
      });
    } catch {
      await localWorkspace.enqueueOutbox({ path: res.path, content: res.content, baseSha256: '', reason: 'new' });
      this.onStateChanged?.();
    }
    return res;
  }

  public async saveMeta(path: string, meta: ProjectMeta, opts?: { workspaceRoot?: string; keepalive?: boolean }) {
    await this.local.saveMeta(path, meta);
    try {
      await this.remote.saveMeta(path, meta, opts);
    } catch { /* keep local copy when offline */ }
    return { ok: true };
  }

  public async listSnapshots(path: string) {
    try {
      const remoteSnaps = await this.remote.listSnapshots(path);
      if (remoteSnaps.length > 0) return remoteSnaps;
    } catch { /* fallback to local snapshots */ }
    return this.local.listSnapshots(path);
  }

  public async restoreSnapshot(path: string, snapId: string) {
    const localSnaps = await this.local.listSnapshots(path);
    if (localSnaps.some((s) => s.id === snapId)) {
      const r = await this.local.restoreSnapshot(path, snapId);
      await this.saveFile(path, r.content, 'restore', { force: true }).catch(() => {});
      return r;
    }
    const r = await this.remote.restoreSnapshot(path, snapId);
    await localWorkspace.writeFile(r.path, r.content, 'restore', true);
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
    if (this.local.canExportOffline(fmt) && !request.allWorks) {
      return this.local.exportDownload(srcPath, content, request, fallbackName);
    }
    return this.remote.exportDownload(srcPath, content, request, fallbackName);
  }

  public async importUpload(file: File, targetPath = '', parts = '') {
    const low = file.name.toLowerCase();
    if (low.endsWith('.mid') || low.endsWith('.midi') || low.endsWith('.mscz') || low.endsWith('.mscx')) {
      const r = await this.remote.importUpload(file, targetPath, parts);
      await localWorkspace.writeFile(r.file.path, r.file.content, 'import', false);
      return r;
    }
    const r = await this.local.importUpload(file, targetPath, parts);
    await this.saveFile(r.file.path, r.file.content, 'import').catch(() => {});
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

  public subscribeEvents(handlers: EventHandlers): () => void {
    const unsubWs = this.remote.subscribeEvents({
      onAi: handlers.onAi,
      onWorkspaceChanged: handlers.onWorkspaceChanged,
      onFileChanged: (info) => {
        handlers.onFileChanged?.(info);
      },
    });
    const unsubNet = subscribeNetworkStatus((status) => {
      if (status.connected) {
        void this.flushOutbox().catch(() => {});
      }
      this.onStateChanged?.();
    });
    return () => {
      unsubWs();
      unsubNet();
    };
  }
}
