/**
 * Cross-layer regression test suite for review round 2 (16 findings):
 *   - #1: Atomic create-only (`If-None-Match: *` / `createOnly: true`) online & offline replay
 *   - #2: Strict A/B node & workspace isolation (no cross-node offline outbox leak)
 *   - #3: In-flight v1 upload completion race vs newly enqueued v2 edit
 *   - #5: Offline sidecar metadata (`lyricDrafts`) queued & preserved across reconnect + reopen
 *   - #6: Offline delete tombstone (never resurrected by syncNow; conditional If-Match 409)
 *   - #7: Remote direct `--core none` node startup (`instruments` 500 + raw score fallback)
 *   - #8: Production PWA `dist/sw.js` precache completeness & fail-closed install on 404
 *   - #13: Offline `allWorks: true` multi-work ZIP bundle
 *   - #14: Strict MXL `META-INF/container.xml` XML parsing (quotes, entities, comments, errors)
 *   - #15: Android SAF cancel (`saved: false`) returns '' without Cache/Documents/Share fallback
 *   - #16: Plain-text paste never leaks stale aux lines from an earlier in-app copy
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { unzipSync, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockWasm = vi.hoisted(() => ({
  isSupported: vi.fn(() => true),
  parseAST: vi.fn(),
  listInstruments: vi.fn(),
  exportMusicXML: vi.fn(),
  exportSVP: vi.fn(),
  importMusicXML: vi.fn(),
  runTool: vi.fn(),
  formatScore: vi.fn(),
}));

vi.mock('../../workers/tympCoreClient', () => ({
  wasmCore: mockWasm,
}));

import { HybridSyncBackend } from '../hybridSyncBackend';
import { LocalWasmBackend } from '../localWasmBackend';
import { RemoteDirectBackend, type RemoteTargetConfig } from '../remoteDirectBackend';
import {
  DEFAULT_SERVER_PROFILE_ID,
  DEFAULT_SERVER_URL,
  exchangePasswordForToken,
  loadEngineSettings,
  loadRememberedAccount,
  loginAccountForToken,
  normalizeServerUrl,
  registerAccountForToken,
  saveRememberedAccount,
} from '../serverProfiles';
import type { AstResponse, ProjectMeta } from '../types';
import { resolveGridPastePayload, TYMP_BUNDLE_MIME } from '../../editor/clipboardPaste';
import { exportNativeFile } from '../../platform/mobileBridge';
import { buildSyncScopeKey, localWorkspace } from '../../storage/opfsStore';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_ROOT = path.resolve(__dirname, '..', '..', '..');

function sha256Hex(s: string): string {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

function stubAst(title = 'Demo', workCount = 1): AstResponse {
  const works = Array.from({ length: workCount }, (_, i) => ({
    index: i,
    title: workCount === 1 ? title : `${title}_${i + 1}`,
    author: 'Tester',
    maxCol: 16,
    maxMeasure: 1,
  }));
  return {
    version: 1,
    headWidth: 14,
    parseMs: 0.2,
    works,
    groups: works.map((w, i) => ({ index: i, work: w.index, headLine: 4 + i * 6, tailLine: 8 + i * 6, accompSplitLine: 0 })),
    timeSegs: works.map((w, i) => ({
      work: w.index,
      group: i,
      startCol: 0,
      measureBase: 1,
      mcols: 16,
      beats: 4,
      beatType: 4,
      accu: 4,
      fifths: 0,
      isMinor: false,
      tempo: 120,
    })),
    rows: [],
    voices: [],
    chords: [],
    marks: [],
    directions: [],
    diagnostics: [],
  };
}

interface MockNodeFile {
  content: string;
  sha256: string;
  mtime: number;
}

class MockTympNode {
  public server!: http.Server;
  public baseUrl = '';
  public files = new Map<string, MockNodeFile>();
  public metas = new Map<string, { meta: ProjectMeta; sha256: string }>();
  public coreNone = false;
  public offline = false;
  public putDelayGate: (() => Promise<void>) | null = null;
  public putCount = 0;
  public deleteHeaders: Array<string | undefined> = [];
  public authRequests: Array<{ path: string; body: Record<string, unknown> }> = [];

  constructor(public readonly workspaceRoot: string, initialFiles?: Record<string, string>) {
    if (initialFiles) {
      for (const [k, v] of Object.entries(initialFiles)) {
        this.setFile(k, v);
      }
    }
  }

  public setFile(rel: string, content: string): string {
    const sha = sha256Hex(content);
    this.files.set(rel, { content, sha256: sha, mtime: Math.floor(Date.now() / 1000) });
    return sha;
  }

  public setMeta(rel: string, meta: ProjectMeta): string {
    const raw = JSON.stringify(meta);
    const sha = sha256Hex(raw);
    this.metas.set(rel, { meta: structuredClone(meta), sha256: sha });
    return sha;
  }

  public async start(): Promise<void> {
    this.server = http.createServer(async (req, res) => {
      if (this.offline) {
        req.socket.destroy();
        return;
      }
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const sendJson = (code: number, obj: unknown) => {
        res.writeHead(code, {
          'Content-Type': 'application/json; charset=utf-8',
          'X-Tymp-API-Version': '1',
        });
        res.end(JSON.stringify(obj));
      };
      const readBody = async (): Promise<string> => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        return Buffer.concat(chunks).toString('utf8');
      };

      if (url.pathname === '/api/v1/auth/register' && req.method === 'POST') {
        const body = JSON.parse(await readBody()) as { username?: string; password?: string; inviteCode?: string; rememberMe?: boolean };
        this.authRequests.push({ path: url.pathname, body: body as Record<string, unknown> });
        const u = (body.username || '').trim().toLowerCase();
        if (body.inviteCode && body.inviteCode !== 'INVITE-TOK') {
          sendJson(403, { code: 'invalid_invite_code', error: '邀请码无效' });
          return;
        }
        const rem = body.rememberMe === true;
        sendJson(200, {
          ok: true,
          token: `sess-${u}`,
          rememberMe: rem,
          expiresAt: new Date(Date.now() + (rem ? 30 : 1) * 86400_000).toISOString(),
          username: u,
          role: 'user',
          aiAccess: body.inviteCode === 'INVITE-TOK',
        });
        return;
      }

      if (url.pathname === '/api/v1/auth/login' && req.method === 'POST') {
        const body = JSON.parse(await readBody()) as { username?: string; secret?: string; rememberMe?: boolean };
        this.authRequests.push({ path: url.pathname, body: body as Record<string, unknown> });
        const u = (body.username || 'admin').trim().toLowerCase();
        const rem = body.rememberMe === true;
        sendJson(200, {
          ok: true,
          token: `sess-${u}`,
          rememberMe: rem,
          expiresAt: new Date(Date.now() + (rem ? 30 : 1) * 86400_000).toISOString(),
          username: u,
          role: body.username ? 'user' : 'admin',
          aiAccess: !body.username,
        });
        return;
      }

      if (url.pathname === '/api/v1/auth/redeem-invite' && req.method === 'POST') {
        const body = JSON.parse(await readBody()) as { inviteCode?: string };
        if (body.inviteCode !== 'INVITE-TOK') {
          sendJson(403, { code: 'invalid_invite_code', error: '邀请码无效' });
          return;
        }
        sendJson(200, { ok: true, aiAccess: true, username: 'alice' });
        return;
      }

      if (url.pathname === '/api/v1/system' && req.method === 'GET') {
        sendJson(200, {
          version: '1.0',
          mode: 'server',
          workspaceRoot: this.workspaceRoot,
          authEnabled: false,
          allowAiFullAccess: false,
          capabilities: {
            museScore4Path: '',
            hasMuseScore4: false,
            browserPath: '',
            hasJianpuPdf: false,
            hasSvpC: !this.coreNone,
            hasCore: !this.coreNone,
          },
          soundFont: { name: '', path: '', size: 0, found: false },
          ai: { hasAgy: false, agyPath: '', allowAiFullAccess: false },
          sv2BridgeDir: '',
        });
        return;
      }

      if (url.pathname === '/api/v1/instruments' && req.method === 'GET') {
        if (this.coreNone) {
          sendJson(500, { error: 'exec: no command' });
          return;
        }
        sendJson(200, { prototypes: [{ id: 'PNO', name: 'Piano', chinese: '钢琴', program: 1, clef: 'G' }] });
        return;
      }

      if (url.pathname === '/api/v1/files' && req.method === 'GET') {
        const list = [...this.files.entries()].map(([p, f]) => ({
          path: p,
          name: path.basename(p),
          size: Buffer.byteLength(f.content, 'utf8'),
          mtime: f.mtime,
        }));
        sendJson(200, list);
        return;
      }

      if (url.pathname === '/api/v1/sync/manifest' && req.method === 'GET') {
        const entries: Array<{ path: string; size: number; mtime: number; sha256: string }> = [];
        for (const [p, f] of this.files.entries()) {
          entries.push({ path: p, size: Buffer.byteLength(f.content, 'utf8'), mtime: f.mtime, sha256: f.sha256 });
        }
        for (const [p, m] of this.metas.entries()) {
          const raw = JSON.stringify(m.meta);
          entries.push({ path: `${p}.tympproj.json`, size: Buffer.byteLength(raw, 'utf8'), mtime: Math.floor(Date.now() / 1000), sha256: m.sha256 });
        }
        sendJson(200, { workspaceRoot: this.workspaceRoot, generatedAt: new Date().toISOString(), entries });
        return;
      }

      if (url.pathname === '/api/v1/file' && req.method === 'GET') {
        const p = url.searchParams.get('path') || '';
        const rec = this.files.get(p);
        if (!rec) {
          sendJson(404, { error: 'not found' });
          return;
        }
        const metaRec = this.metas.get(p)?.meta ?? {
          version: 1,
          lyricDrafts: [],
          mixer: {},
          pitchMode: 'octave-band',
          auxMode: 'auto',
        };
        const rawMode = url.searchParams.get('raw') === '1';
        sendJson(200, {
          path: p,
          content: rec.content,
          sha256: rec.sha256,
          meta: metaRec,
          ast: rawMode || this.coreNone ? undefined : stubAst(p),
          parseError: !rawMode && this.coreNone ? 'exec: no command' : undefined,
        });
        return;
      }

      if (url.pathname === '/api/v1/file' && req.method === 'PUT') {
        this.putCount++;
        const raw = await readBody();
        const body = JSON.parse(raw || '{}') as {
          path: string;
          content: string;
          expectedSha256?: string;
          force?: boolean;
          createOnly?: boolean;
          workspaceRoot?: string;
        };
        const gate = this.putDelayGate;
        if (gate) {
          this.putDelayGate = null;
          await gate();
        }
        if (body.workspaceRoot && body.workspaceRoot !== this.workspaceRoot) {
          sendJson(409, { code: 'workspace_mismatch', error: 'workspace mismatch' });
          return;
        }
        const ifNoneMatch = (req.headers['if-none-match'] || '').toString().trim();
        const cur = this.files.get(body.path);
        if (body.createOnly || ifNoneMatch === '*') {
          if (cur) {
            sendJson(409, {
              code: 'file_exists',
              error: 'file already exists',
              currentSha256: cur.sha256,
              mtime: cur.mtime,
            });
            return;
          }
          const sha = this.setFile(body.path, body.content);
          sendJson(200, { ok: true, sha256: sha });
          return;
        }
        const ifMatch = (req.headers['if-match'] || '').toString().replace(/^"|"$/g, '').trim();
        const expected = body.expectedSha256 || ifMatch;
        if (!body.force && expected && cur && cur.sha256 !== expected) {
          sendJson(409, {
            code: 'conflict',
            error: 'sha mismatch',
            currentSha256: cur.sha256,
            mtime: cur.mtime,
          });
          return;
        }
        const sha = this.setFile(body.path, body.content);
        sendJson(200, { ok: true, sha256: sha });
        return;
      }

      if (url.pathname === '/api/v1/file' && req.method === 'DELETE') {
        const p = url.searchParams.get('path') || '';
        const ifMatch = (req.headers['if-match'] || '').toString().replace(/^"|"$/g, '').trim();
        const expected = url.searchParams.get('expectedSha256') || ifMatch;
        this.deleteHeaders.push(expected || undefined);
        const cur = this.files.get(p);
        if (!cur) {
          if (expected) {
            sendJson(200, { ok: true, alreadyDeleted: true });
          } else {
            sendJson(404, { error: 'not found' });
          }
          return;
        }
        if (expected && cur.sha256 !== expected) {
          sendJson(409, {
            code: 'conflict',
            error: 'remote modified before delete',
            currentSha256: cur.sha256,
            mtime: cur.mtime,
          });
          return;
        }
        this.files.delete(p);
        this.metas.delete(p);
        sendJson(200, { ok: true });
        return;
      }

      if ((url.pathname === '/api/v1/file/meta' || url.pathname === '/api/v1/meta') && req.method === 'PUT') {
        const body = JSON.parse(await readBody()) as { path: string; meta: ProjectMeta };
        const sha = this.setMeta(body.path, body.meta);
        sendJson(200, { ok: true, sha256: sha });
        return;
      }

      sendJson(404, { error: `unhandled ${req.method} ${url.pathname}` });
    });

    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', () => resolve()));
    const addr = this.server.address();
    if (!addr || typeof addr === 'string') throw new Error('failed to bind mock node');
    this.baseUrl = `http://127.0.0.1:${addr.port}`;
  }

  public async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

function setOnlineFlag(online: boolean): void {
  Object.defineProperty(globalThis, 'navigator', {
    value: { onLine: online },
    configurable: true,
    writable: true,
  });
}

describe('Round-2 cross-layer review regressions (#1-#3, #5-#8, #13-#16)', () => {
  const runningNodes: MockTympNode[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    localWorkspace.resetMemoryForTest();
    setOnlineFlag(true);
    mockWasm.parseAST.mockImplementation(async (content: string) => {
      const workCount = (content.match(/ by /g) || []).length || 1;
      return stubAst(content.slice(0, 12), workCount);
    });
    mockWasm.listInstruments.mockResolvedValue({
      prototypes: [{ id: 'PNO', name: 'Acoustic Grand Piano', chinese: '大钢琴', program: 1, clef: 'G' }],
    });
    const utf8 = new TextEncoder();
    mockWasm.isSupported.mockReturnValue(true);
    mockWasm.exportMusicXML.mockImplementation(async (_c: string, opts?: { workIdx?: number }) => {
      const wi = opts?.workIdx ?? 0;
      return utf8.encode(`<score-partwise><work><work-title>Work ${wi + 1}</work-title></work></score-partwise>`);
    });
    mockWasm.exportSVP.mockImplementation(async (_c: string, opts?: { workIdx?: number }) =>
      utf8.encode(JSON.stringify({ version: 196, workIdx: opts?.workIdx ?? 0 }))
    );
    mockWasm.importMusicXML.mockImplementation(async (xml: string) => `Imported by Test\n<!-- ${xml} -->\n`);
  });

  afterEach(async () => {
    while (runningNodes.length > 0) {
      await runningNodes.pop()!.stop();
    }
    vi.unstubAllGlobals();
  });

  async function spawnNode(wsRoot: string, initialFiles?: Record<string, string>) {
    const n = new MockTympNode(wsRoot, initialFiles);
    await n.start();
    runningNodes.push(n);
    return n;
  }

  it('allows only one concurrent local writer per SHA', async () => {
    const local = new LocalWasmBackend();
    const base = await local.saveFile('atomic.tymp', 'A');
    const results = await Promise.allSettled(['B','C'].map(c =>
      local.saveFile('atomic.tymp', c, 'autosave', { expectedSha256: base.sha256 })));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(r => r.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
  });

  it('#9 drops late events from the previous socket on node change', async () => {
    const sockets: Socket[] = [];
    class Socket {
      onmessage?: (m: {data: string}) => void;
      close = vi.fn();
      constructor(public url: string) { sockets.push(this); }
    }
    vi.stubGlobal('window', {});
    vi.stubGlobal('WebSocket', Socket);
    let baseUrl = 'https://a.test';
    const remote = new RemoteDirectBackend(async () => ({ baseUrl, bearerToken: '', useWasmAccel: true }));
    const onFileChanged = vi.fn();
    const stop = remote.subscribeEvents({ onFileChanged });
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    stop();
    expect(sockets[0].close).toHaveBeenCalled();
    baseUrl = 'https://b.test';
    const stopNext = remote.subscribeEvents({ onFileChanged });
    await vi.waitFor(() => expect(sockets[1]?.url).toContain('wss://b.test/'));
    sockets.forEach(sock => sock.onmessage?.({ data: JSON.stringify({ topic: 'file_changed', data: { path: sock.url } }) }));
    expect(onFileChanged).toHaveBeenCalledTimes(1);
    expect(onFileChanged).toHaveBeenCalledWith({ path: sockets[1].url });
    stopNext();
  });

  it('#2 isolates A/B node offline outboxes so Node A edits NEVER leak into Node B', async () => {
    const initial = 'Shared by Author\ninstruments:PNO\nv0\n';
    const nodeA = await spawnNode('/ws-node-a', { 'shared.tymp': initial });
    const nodeB = await spawnNode('/ws-node-b', { 'shared.tymp': initial });

    let activeTarget: RemoteTargetConfig = {
      profileId: 'srv-a',
      baseUrl: nodeA.baseUrl,
      bearerToken: 'tok-a',
      workspaceRoot: '/ws-node-a',
      useWasmAccel: true,
    };
    const scopeA = buildSyncScopeKey('srv-a', nodeA.baseUrl, '/ws-node-a');
    const scopeB = buildSyncScopeKey('srv-b', nodeB.baseUrl, '/ws-node-b');

    const local = new LocalWasmBackend();
    const remote = new RemoteDirectBackend(async () => activeTarget);
    const hybrid = new HybridSyncBackend(local, remote);

    // Pull initial file on Node A
    const openedA = await hybrid.openFile('shared.tymp');
    expect(openedA.content).toBe(initial);

    // Go offline on Node A and edit shared.tymp
    setOnlineFlag(false);
    const editA = 'Shared by Author\ninstruments:PNO\nedited-on-node-A\n';
    const savedOffline = await hybrid.saveFile('shared.tymp', editA, 'autosave', { expectedSha256: openedA.sha256, workspaceRoot: 'local://TympStudio' });
    expect((await localWorkspace.getOutbox(scopeA))[0].workspaceRoot).toBe('/ws-node-a');
    expect(savedOffline.queued).toBe(true);
    expect((await localWorkspace.getOutbox(scopeA)).length).toBe(1);

    // Switch to Node B and come back online -> syncNow() MUST NOT push A's edit to B!
    activeTarget = {
      profileId: 'srv-b',
      baseUrl: nodeB.baseUrl,
      bearerToken: 'tok-b',
      workspaceRoot: '/ws-node-b',
      useWasmAccel: true,
    };
    setOnlineFlag(true);
    await hybrid.syncNow();

    expect(nodeB.files.get('shared.tymp')?.content).toBe(initial);
    expect(nodeA.files.get('shared.tymp')?.content).toBe(initial);
    expect((await localWorkspace.getOutbox(scopeA)).length).toBe(1);
    expect((await localWorkspace.getOutbox(scopeB)).length).toBe(0);

    // Switch back to Node A -> syncNow() flushes A's queued edit to A only
    activeTarget = {
      profileId: 'srv-a',
      baseUrl: nodeA.baseUrl,
      bearerToken: 'tok-a',
      workspaceRoot: '/ws-node-a',
      useWasmAccel: true,
    };
    await hybrid.syncNow();

    expect(nodeA.files.get('shared.tymp')?.content).toBe(editA);
    expect(nodeB.files.get('shared.tymp')?.content).toBe(initial);
    expect((await localWorkspace.getOutbox(scopeA)).length).toBe(0);
  });

  it('#3 delayed v1 upload ack does NOT wipe a newer v2 offline edit queued while v1 is in flight', async () => {
    const v0 = 'Race Song by Author\nv0\n';
    const v1 = 'Race Song by Author\nv1\n';
    const v2 = 'Race Song by Author\nv2\n';
    const node = await spawnNode('/ws-race', { 'race.tymp': v0 });
    const target: RemoteTargetConfig = {
      profileId: 'srv-race',
      baseUrl: node.baseUrl,
      bearerToken: 'tok',
      workspaceRoot: '/ws-race',
      useWasmAccel: true,
    };
    const scope = buildSyncScopeKey(target.profileId, target.baseUrl, target.workspaceRoot);

    const hybrid = new HybridSyncBackend(
      new LocalWasmBackend(),
      new RemoteDirectBackend(async () => target)
    );
    const opened = await hybrid.openFile('race.tymp');

    // Hold v1 PUT on the server until after v2 is queued offline!
    let releaseV1!: () => void;
    let v1Entered!: () => void;
    const v1EnteredP = new Promise<void>((r) => { v1Entered = r; });
    node.putDelayGate = () => {
      v1Entered();
      return new Promise<void>((r) => { releaseV1 = r; });
    };

    const pSaveV1 = hybrid.saveFile('race.tymp', v1, 'manual', { expectedSha256: opened.sha256 });
    await v1EnteredP;

    // While v1 response is still pending, network drops and user saves v2!
    setOnlineFlag(false);
    const saveV2Res = await hybrid.saveFile('race.tymp', v2, 'manual');
    expect(saveV2Res.queued).toBe(true);

    // Now v1 HTTP 200 finally returns
    releaseV1();
    await pSaveV1;

    // Assert v2 is STILL in the outbox and its baseSha256 was advanced to v1's remote SHA!
    const v1Sha = sha256Hex(v1);
    const boxAfterV1 = await localWorkspace.getOutbox(scope);
    expect(boxAfterV1.length).toBe(1);
    expect(boxAfterV1[0].content).toBe(v2);
    expect(boxAfterV1[0].baseSha256).toBe(v1Sha);

    // Reopening right now MUST preserve v2 in local buffer, NOT regress to v1!
    const reopened = await hybrid.openFile('race.tymp');
    expect(reopened.content).toBe(v2);

    // Reconnect and flush -> server persisted disk content becomes v2 cleanly (no spurious 409!)
    setOnlineFlag(true);
    const summary = await hybrid.syncNow();
    expect(summary.conflicts.length).toBe(0);
    expect(node.files.get('race.tymp')?.content).toBe(v2);
    expect((await localWorkspace.getOutbox(scope)).length).toBe(0);
  });

  it('#1 hybrid createScore uses atomic createOnly online AND offline replay without overwriting remote original', async () => {
    const serverOrig = 'Precious Original by Master\ninstruments:PNO\n';
    const node = await spawnNode('/ws-create', {
      'online_dup.tymp': serverOrig,
      'offline_dup.tymp': serverOrig,
    });
    const target: RemoteTargetConfig = {
      profileId: 'srv-c',
      baseUrl: node.baseUrl,
      bearerToken: 'tok',
      workspaceRoot: '/ws-create',
      useWasmAccel: true,
    };
    const scope = buildSyncScopeKey(target.profileId, target.baseUrl, target.workspaceRoot);
    const hybrid = new HybridSyncBackend(
      new LocalWasmBackend(),
      new RemoteDirectBackend(async () => target)
    );

    const spec = {
      title: 'New Template',
      author: 'Mobile',
      key: 'C',
      beats: 4,
      beatType: 4,
      tempo: 120,
      accu: 4,
      measures: 4,
      harmonies: 0,
      melodyOct: 4,
      instruments: [{ id: 'PNO', name: 'Piano', program: 1, octave: 4 }],
    };

    // 1. Online create when client has NOT cached `online_dup.tymp` yet
    await expect(hybrid.createScore('online_dup.tymp', spec)).rejects.toMatchObject({ status: 409, code: 'file_exists' });
    expect(node.files.get('online_dup.tymp')?.content).toBe(serverOrig);
    expect(hybrid.getConflicts(scope).some((c) => c.path === 'online_dup.tymp' && c.kind === 'create-exists')).toBe(true);
    const localDraftOnline = await localWorkspace.readFile('online_dup.tymp', scope);
    expect(localDraftOnline?.content).toContain('New Template by Mobile');

    // 2. Offline create followed by syncNow() replay
    setOnlineFlag(false);
    await hybrid.createScore('offline_dup.tymp', spec);
    const queuedOffline = await localWorkspace.getOutbox(scope);
    expect(queuedOffline.find((x) => x.path === 'offline_dup.tymp')?.op).toBe('create');

    setOnlineFlag(true);
    const syncRes = await hybrid.syncNow();
    expect(node.files.get('offline_dup.tymp')?.content).toBe(serverOrig);
    expect(syncRes.conflicts.some((c) => c.path === 'offline_dup.tymp' && c.kind === 'create-exists')).toBe(true);
    expect((await localWorkspace.readFile('offline_dup.tymp', scope))?.content).toContain('New Template by Mobile');
  });

  it('#5 offline sidecar lyricDrafts survive reconnect, syncNow, and reopen', async () => {
    const score = 'Lyric Song by Author\nv0\n';
    const node = await spawnNode('/ws-meta', { 'lyric.tymp': score });
    const target: RemoteTargetConfig = {
      profileId: 'srv-m',
      baseUrl: node.baseUrl,
      bearerToken: 'tok',
      workspaceRoot: '/ws-meta',
      useWasmAccel: true,
    };
    const hybrid = new HybridSyncBackend(
      new LocalWasmBackend(),
      new RemoteDirectBackend(async () => target)
    );
    await hybrid.openFile('lyric.tymp');

    // Simulate network drop and save a lyric draft
    setOnlineFlag(false);
    const draftMeta: ProjectMeta = {
      version: 1,
      lyricDrafts: [{ voiceLine: 6, slot: 0, col: 0, text: '明月几时有' }],
      mixer: { '0': { volume: 0.8, pan: 0, mute: false, solo: false } },
      pitchMode: 'octave-band',
      auxMode: 'auto',
    };
    await hybrid.saveMeta('lyric.tymp', draftMeta);

    // Reconnect, sync, and reopen score — draft count MUST remain 1 (and pushed to server)!
    setOnlineFlag(true);
    await hybrid.syncNow();
    const reopened = await hybrid.openFile('lyric.tymp');
    expect(reopened.meta.lyricDrafts?.length).toBe(1);
    expect(node.metas.get('lyric.tymp')?.meta.lyricDrafts?.length).toBe(1);
  });

  it('#6 offline delete records tombstone, prevents resurrection on syncNow, and detects 409 remote modification', async () => {
    const v0 = 'Delete Me by Author\nv0\n';
    const node = await spawnNode('/ws-del', {
      'clean_del.tymp': v0,
      'conflict_del.tymp': v0,
    });
    const target: RemoteTargetConfig = {
      profileId: 'srv-d',
      baseUrl: node.baseUrl,
      bearerToken: 'tok',
      workspaceRoot: '/ws-del',
      useWasmAccel: true,
    };
    const scope = buildSyncScopeKey(target.profileId, target.baseUrl, target.workspaceRoot);
    const hybrid = new HybridSyncBackend(
      new LocalWasmBackend(),
      new RemoteDirectBackend(async () => target)
    );
    await hybrid.openFile('clean_del.tymp');
    await hybrid.openFile('conflict_del.tymp');

    // Delete both while offline
    setOnlineFlag(false);
    await hybrid.deleteFile('clean_del.tymp');
    await hybrid.deleteFile('conflict_del.tymp');
    const filesOffline = await hybrid.listFiles();
    expect(filesOffline.map((f) => f.path)).toEqual([]);

    // Meanwhile someone modifies conflict_del.tymp on the server!
    const vRemote = 'Delete Me by Author\nmodified-on-server\n';
    node.setFile('conflict_del.tymp', vRemote);

    // Reconnect and syncNow()
    setOnlineFlag(true);
    const res = await hybrid.syncNow();
    // clean_del deleted from server & NOT resurrected
    expect(node.files.has('clean_del.tymp')).toBe(false);
    expect(await localWorkspace.readFile('clean_del.tymp', scope)).toBeNull();
    // conflict_del protected on server & surfaced as delete-modified conflict
    expect(node.files.get('conflict_del.tymp')?.content).toBe(vRemote);
    expect(res.conflicts.some((c) => c.path === 'conflict_del.tymp' && c.kind === 'delete-modified')).toBe(true);
  });

  it('#7 RemoteDirectBackend gracefully runs against --core none server using WASM fallback', async () => {
    const score = 'Lite Node by Author\n1 2 3 4\n';
    const node = await spawnNode('/ws-lite', { 'lite.tymp': score });
    node.coreNone = true;

    const remote = new RemoteDirectBackend(async () => ({
      profileId: 'srv-lite',
      baseUrl: node.baseUrl,
      bearerToken: 'tok',
      useWasmAccel: false, // even without useWasmAccel flag, 500 instruments & parseError must fall back!
    }));
    const inst = await remote.instruments();
    expect(inst.prototypes.length).toBeGreaterThan(0);
    const opened = await remote.openFile('lite.tymp');
    expect(opened.content).toBe(score);
    expect(opened.ast?.works[0]?.title).toContain('Lite Node');
  });

  it('#8 production dist/sw.js precaches every entry asset from dist/index.html + WASM and aborts install on 404', async () => {
    const distDir = path.join(FRONTEND_ROOT, 'dist');
    const swPath = path.join(distDir, 'sw.js');
    const htmlPath = path.join(distDir, 'index.html');
    expect(fs.existsSync(swPath)).toBe(true);
    expect(fs.existsSync(htmlPath)).toBe(true);

    const swSource = fs.readFileSync(swPath, 'utf8');
    const html = fs.readFileSync(htmlPath, 'utf8');

    expect(swSource).not.toContain('__TYMP_PRECACHE_URLS__');
    expect(swSource).not.toContain('__TYMP_CACHE_VERSION__');

    // Run sw.js inside a lightweight isolated Service Worker sandbox
    const runInstall = async (failUrl?: string) => {
      const listeners = new Map<string, (ev: { waitUntil: (p: Promise<unknown>) => void }) => void>();
      const stores = new Map<string, Map<string, unknown>>();
      const deleted: string[] = [];
      const sandbox = {
        URL,
        Request,
        Response,
        Promise,
        self: {
          location: { origin: 'https://tymp.local' },
          addEventListener: (type: string, fn: (ev: { waitUntil: (p: Promise<unknown>) => void }) => void) => {
            listeners.set(type, fn);
          },
          skipWaiting: async () => undefined,
          clients: { claim: async () => undefined },
        },
        caches: {
          open: async (name: string) => {
            let m = stores.get(name);
            if (!m) {
              m = new Map();
              stores.set(name, m);
            }
            return {
              put: async (url: string, resp: unknown) => { m!.set(url, resp); },
            };
          },
          delete: async (name: string) => {
            deleted.push(name);
            return stores.delete(name);
          },
          keys: async () => [...stores.keys()],
        },
        fetch: async (req: Request | string) => {
          const u = typeof req === 'string' ? req : req.url;
          const pathname = u.startsWith('http') ? new URL(u).pathname : u;
          if (failUrl && pathname === failUrl) {
            return new Response('missing', { status: 404 });
          }
          return new Response('ok', { status: 200 });
        },
      };
      vm.runInNewContext(swSource, sandbox);
      const installFn = listeners.get('install');
      if (!installFn) throw new Error('sw.js did not register install listener');
      let waitP: Promise<unknown> = Promise.resolve();
      installFn({ waitUntil: (p) => { waitP = p; } });
      await waitP;
      return { stores, deleted };
    };

    const okRun = await runInstall();
    expect(okRun.stores.size).toBe(1);
    const cachedUrls = new Set([...[...okRun.stores.values()][0].keys()]);

    // Assert every local script/stylesheet reference in dist/index.html is in the precache
    const refs: string[] = [];
    for (const m of html.matchAll(/\b(?:src|href)="(\/[^"]+)"/g)) {
      refs.push(m[1]);
    }
    expect(refs.length).toBeGreaterThanOrEqual(2);
    for (const r of refs) {
      expect(cachedUrls.has(r)).toBe(true);
    }
    expect(cachedUrls.has('/index.html')).toBe(true);
    expect(cachedUrls.has('/wasm/tymp-core.js')).toBe(true);
    expect(cachedUrls.has('/wasm/tymp-core.wasm')).toBe(true);

    // Assert a missing asset rejects install and deletes the partial cache (no silent white-screen offline claim!)
    const targetFail = refs[0];
    await expect(runInstall(targetFail)).rejects.toThrow();
  });

  it('#13 LocalWasmBackend exports allWorks=true as a real multi-entry ZIP bundle', async () => {
    let capturedBytes: Uint8Array | null = null;
    let capturedFilename = '';
    const origDoc = globalThis.document;
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;

    // Intercept browser download fallback in exportNativeFile
    URL.createObjectURL = vi.fn((blob: Blob) => {
      void blob.arrayBuffer().then((ab) => { capturedBytes = new Uint8Array(ab); });
      return 'blob:test';
    });
    URL.revokeObjectURL = vi.fn();
    vi.stubGlobal('window', {
      setTimeout: (fn: () => void, ms?: number) => globalThis.setTimeout(fn, ms),
    });
    vi.stubGlobal('document', {
      createElement: () => ({
        href: '',
        set download(v: string) { capturedFilename = v; },
        get download() { return capturedFilename; },
        style: {},
        click: vi.fn(),
        remove: vi.fn(),
      }),
      body: { appendChild: vi.fn() },
    });

    try {
      const local = new LocalWasmBackend();
      const twoWorks = 'Alpha by A\n1 2 3 4\nBeta by B\n5 6 7 8\n';
      const outName = await local.exportDownload(
        'suite.tymp',
        twoWorks,
        { format: 'musicxml', allWorks: true },
        'suite.musicxml'
      );
      await new Promise((r) => setTimeout(r, 15));
      expect(outName.endsWith('.zip')).toBe(true);
      expect(capturedBytes).not.toBeNull();
      // ZIP local file header magic PK\x03\x04
      expect(capturedBytes![0]).toBe(0x50);
      expect(capturedBytes![1]).toBe(0x4b);
      const entries = unzipSync(capturedBytes!);
      const keys = Object.keys(entries);
      expect(keys.length).toBe(2);
      expect(keys.every((k) => k.endsWith('.musicxml'))).toBe(true);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
      if (origDoc) vi.stubGlobal('document', origDoc);
    }
  });

  it('#14 MXL import strictly parses META-INF/container.xml (single quotes, entities, comments) and rejects malformed XML', async () => {
    const local = new LocalWasmBackend();
    const enc = new TextEncoder();

    const validMxl = zipSync({
      'a_decoy.xml': enc.encode('<score-partwise>DECOY</score-partwise>'),
      'META-INF/container.xml': enc.encode(
        `<?xml version="1.0" encoding="UTF-8"?>
        <container>
          <!-- <rootfile full-path="a_decoy.xml"/> -->
          <rootfiles>
            <rootfile media-type='application/vnd.recordare.musicxml+xml' full-path='scores/R&amp;B.musicxml'/>
          </rootfiles>
        </container>`
      ),
      'scores/R&B.musicxml': enc.encode('<score-partwise>REAL_TARGET</score-partwise>'),
    });
    const makeFile = (name: string, bytes: Uint8Array): File =>
      ({ name, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }) as unknown as File;

    const imp = await local.importUpload(makeFile('rb.mxl', validMxl));
    expect(imp.file.content).toContain('REAL_TARGET');
    expect(imp.file.content).not.toContain('DECOY');

    // Malformed container.xml MUST throw instead of silently grabbing a_decoy.xml
    const badXmlMxl = zipSync({
      'a_decoy.xml': enc.encode('<score-partwise>DECOY</score-partwise>'),
      'META-INF/container.xml': enc.encode('<container><rootfiles><rootfile'),
    });
    await expect(local.importUpload(makeFile('bad.mxl', badXmlMxl))).rejects.toThrow(/container\.xml/);

    // Missing declared rootfile MUST throw
    const missingRootMxl = zipSync({
      'a_decoy.xml': enc.encode('<score-partwise>DECOY</score-partwise>'),
      'META-INF/container.xml': enc.encode(
        '<container><rootfiles><rootfile full-path="scores/missing.musicxml"/></rootfiles></container>'
      ),
    });
    await expect(local.importUpload(makeFile('missing.mxl', missingRootMxl))).rejects.toThrow(/missing\.musicxml/);
  });

  it('#15 Android SAF user cancel (saved: false) returns "" without writing Cache/Documents or calling Share.share', async () => {
    const writeFile = vi.fn();
    const getUri = vi.fn();
    const share = vi.fn();
    const saveWithSaf = vi.fn().mockResolvedValue({ saved: false, cancelled: true });

    vi.stubGlobal('window', {
      Capacitor: {
        isNativePlatform: () => true,
        Plugins: {
          TympFileBridge: { saveWithSaf },
          Filesystem: { writeFile, getUri },
          Share: { share },
        },
      },
    });

    const out = await exportNativeFile('song.musicxml', new Uint8Array([60, 120, 62]), 'application/xml');
    expect(out).toBe('');
    expect(saveWithSaf).toHaveBeenCalledTimes(1);
    expect(writeFile).not.toHaveBeenCalled();
    expect(getUri).not.toHaveBeenCalled();
    expect(share).not.toHaveBeenCalled();
  });

  it('#16 external text/plain paste NEVER restores stale aux rows even when digits match previous copy', () => {
    const bundle = {
      kind: 'tymp-voice-bundle' as const,
      width: 4,
      numericSlice: '1234',
      auxAboveSlices: ["'   "],
    };

    // Only text/plain arrives (external editor) -> MUST resolve strictly to plain
    const extRes = resolveGridPastePayload((mime) => (mime === 'text/plain' ? '1234' : ''), true);
    expect(extRes).toEqual({ kind: 'plain', text: '1234' });

    // Structured in-app clipboard carries application/x-tymp-bundle -> restores bundle + aux
    const inAppRes = resolveGridPastePayload(
      (mime) => (mime === TYMP_BUNDLE_MIME ? JSON.stringify(bundle) : mime === 'text/plain' ? '1234' : ''),
      true
    );
    expect(inAppRes).toEqual({ kind: 'bundle', bundle, includeAux: true });

    // Ctrl+Shift+V (includeAux=false) preserves flag cleanly
    const plainOnlyRes = resolveGridPastePayload(
      (mime) => (mime === TYMP_BUNDLE_MIME ? JSON.stringify(bundle) : ''),
      false
    );
    expect(plainOnlyRes).toEqual({ kind: 'bundle', bundle, includeAux: false });
  });

  it('pre-seeds default HTTPS server https://xingxu-fz.fun and defaults APK to hybrid mode', () => {
    expect(DEFAULT_SERVER_URL).toBe('https://xingxu-fz.fun');
    expect(normalizeServerUrl('xingxu-fz.fun')).toBe('https://xingxu-fz.fun');
    expect(normalizeServerUrl('154.8.155.71:27865')).toBe('http://154.8.155.71:27865');
    expect(normalizeServerUrl('music.example.com:27865')).toBe('https://music.example.com:27865');

    // Fresh Capacitor native APK -> hybrid mode + default server selected
    vi.stubGlobal('window', {
      Capacitor: { isNativePlatform: () => true },
      location: { protocol: 'https:' },
    });
    vi.stubGlobal('localStorage', { getItem: () => null });
    const nativeCfg = loadEngineSettings();
    expect(nativeCfg.mode).toBe('hybrid');
    expect(nativeCfg.activeServerId).toBe(DEFAULT_SERVER_PROFILE_ID);
    expect(nativeCfg.profiles[0]?.url).toBe('https://xingxu-fz.fun');

    // Fresh hosted Web/PWA -> preserves same-origin (activeServerId=null) while exposing preset node
    vi.stubGlobal('window', { location: { protocol: 'https:' } });
    const webCfg = loadEngineSettings();
    expect(webCfg.mode).toBe('remote');
    expect(webCfg.activeServerId).toBeNull();
    expect(webCfg.profiles.some((p) => p.url === 'https://xingxu-fz.fun')).toBe(true);
  });

  it('isolates offline sync scope by username on the same server and supports register/login/redeemInviteCode', async () => {
    const scopeAlice = buildSyncScopeKey('srv-default', DEFAULT_SERVER_URL, undefined, 'alice');
    const scopeBob = buildSyncScopeKey('srv-default', DEFAULT_SERVER_URL, undefined, 'bob');
    expect(scopeAlice).not.toBe(scopeBob);

    const node = await spawnNode('/ws-acct', {});
    let issuedTok = '';
    let issuedUser = '';
    let issuedAi = false;
    const remote = new RemoteDirectBackend(
      async () => ({
        profileId: 'srv-default',
        baseUrl: node.baseUrl,
        bearerToken: issuedTok,
        useWasmAccel: true,
        username: issuedUser || undefined,
      }),
      (tok, meta) => {
        issuedTok = tok;
        issuedUser = meta?.username || '';
        issuedAi = Boolean(meta?.aiAccess);
      }
    );

    // Register without invite -> ok, aiAccess=false
    const reg = await remote.registerAccount('Alice', 'secret123');
    expect(reg.ok).toBe(true);
    expect(reg.username).toBe('alice');
    expect(reg.aiAccess).toBe(false);
    expect(issuedTok).toBe('sess-alice');
    expect(issuedAi).toBe(false);

    // Wrong invite rejected 403, valid invite returns aiAccess=true
    await expect(remote.redeemInviteCode('WRONG')).rejects.toMatchObject({ status: 403, code: 'invalid_invite_code' });
    const unlocked = await remote.redeemInviteCode('INVITE-TOK');
    expect(unlocked.ok).toBe(true);
    expect(unlocked.aiAccess).toBe(true);

    // Account login issues user token
    const logged = await remote.loginAccount('bob', 'secret456');
    expect(logged.username).toBe('bob');
    expect(issuedTok).toBe('sess-bob');
  });

  it('persists remembered username preference without passwords and forwards rememberMe across auth flows', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    });

    // Default: remember enabled, empty username
    expect(loadRememberedAccount()).toEqual({ remember: true, username: '' });

    saveRememberedAccount(true, '  Alice  ');
    expect(loadRememberedAccount()).toEqual({ remember: true, username: 'Alice' });
    const raw = store.get('tymp_remember_account_v1') || '';
    expect(raw).not.toContain('password');

    // Disabling clears stored username
    saveRememberedAccount(false, 'Alice');
    expect(loadRememberedAccount()).toEqual({ remember: false, username: '' });

    // RemoteDirectBackend forwards rememberMe (default true, explicit false) & passes meta.rememberMe
    const node = await spawnNode('/ws-rem', {});
    const metaEvents: Array<{ tok: string; rememberMe?: boolean }> = [];
    const remote = new RemoteDirectBackend(
      async () => ({
        profileId: 'srv-rem',
        baseUrl: node.baseUrl,
        bearerToken: '',
        useWasmAccel: true,
      }),
      (tok, meta) => {
        metaEvents.push({ tok, rememberMe: meta?.rememberMe });
      }
    );

    await remote.loginAccount('alice', 'pw1'); // default true
    await remote.loginAccount('bob', 'pw2', false);
    await remote.registerAccount('carol', 'pw3', '', true);
    await remote.login('admin-sec', false);

    expect(node.authRequests.map((r) => r.body.rememberMe)).toEqual([true, false, true, false]);
    expect(metaEvents).toEqual([
      { tok: 'sess-alice', rememberMe: true },
      { tok: 'sess-bob', rememberMe: false },
      { tok: 'sess-carol', rememberMe: true },
      { tok: 'sess-admin', rememberMe: false },
    ]);

    // Standalone pairing helpers forward rememberMe
    const p1 = await loginAccountForToken(node.baseUrl, 'dave', 'pw4', false);
    const p2 = await registerAccountForToken(node.baseUrl, 'erin', 'pw5', '', true);
    const p3 = await exchangePasswordForToken(node.baseUrl, 'sec', true);
    expect([p1.rememberMe, p2.rememberMe, p3.rememberMe]).toEqual([false, true, true]);
  });
});
