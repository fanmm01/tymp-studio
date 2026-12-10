import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../api/client';
import type { AstResponse, ProjectMeta, SystemInfo } from '../../api/types';
import { __resetStoreInternalTimersForTest, useStudioStore } from '../studioStore';

const EMPTY_AST: AstResponse = {
  version: 1,
  parseMs: 1,
  headWidth: 12,
  works: [],
  timeSegs: [],
  groups: [],
  rows: [],
  voices: [],
  chords: [],
  marks: [],
  directions: [],
  diagnostics: [],
};

function makeSystem(): SystemInfo {
  return {
    version: '1.3.1',
    mode: 'web',
    workspaceRoot: '/ws',
    authEnabled: false,
    allowAiFullAccess: true,
    capabilities: {
      museScore4Path: '',
      hasMuseScore4: false,
      browserPath: '',
      hasJianpuPdf: false,
      hasSvpC: true,
    },
    soundFont: { name: '', path: '', size: 0, found: false },
    ai: { hasAgy: true, agyPath: '/usr/bin/agy', allowAiFullAccess: true },
    sv2BridgeDir: '',
  };
}

describe('studioStore AI session persistence, switching, clearing & background turn routing', () => {
  let savedMetas: { path: string; meta: ProjectMeta }[] = [];

  beforeEach(() => {
    __resetStoreInternalTimersForTest();
    savedMetas = [];
    vi.spyOn(api, 'saveMeta').mockImplementation(async (path, meta) => {
      savedMetas.push({ path, meta: structuredClone(meta) });
      return { ok: true };
    });
    useStudioStore.setState({
      booted: true,
      auth: { authEnabled: false, authenticated: true, allowAiFullAccess: true, elevated: true, elevatedUntil: '' },
      system: makeSystem(),
      aiSource: 'local',
      permissionMode: 'patch-review',
      aiModel: 'gemini-4-neon-xhigh',
      aiEffort: 'medium',
      activeTurnId: null,
      activeTurnSource: null,
      activeTurnSessionId: null,
      activeTurnFilePath: null,
      aiSessions: [],
      activeAiSessionId: null,
      activeLocalAiSessionId: null,
      activeCloudAiSessionId: null,
      messages: [],
      proposals: [],
      turns: [],
      aiArtifacts: [],
    });
  });

  afterEach(() => {
    __resetStoreInternalTimersForTest();
    vi.restoreAllMocks();
  });

  it('persists sessions across score switches, creates new sessions, switches back, and clears cleanly', async () => {
    const chatPayloads: { prompt: string; conversationId?: string; permission?: string }[] = [];
    let turnSeq = 0;
    vi.spyOn(api, 'aiChat').mockImplementation(async (req) => {
      chatPayloads.push({ prompt: req.prompt, conversationId: req.conversationId, permission: req.permission });
      return { turnId: `turn_${++turnSeq}` };
    });

    // Open Score A with zero prior sessions
    useStudioStore.getState().loadOpenedResult({
      path: 'scoreA.tymp',
      content: 'Score A\n',
      sha256: 'sha-a',
      meta: { version: 1 },
      ast: EMPTY_AST,
    });

    // Send prompt #1 in Session 1
    await useStudioStore.getState().sendAiPrompt('帮我配副歌和弦');
    useStudioStore.getState().handleAiEvent({
      type: 'delta',
      turnId: 'turn_1',
      conversationId: 'conv-sess-1',
      model: 'gemini-4-neon-xhigh',
      text: '已建议 C-G-Am-F 进行',
      timestamp: '2026-12-10T12:00:01Z',
    });
    useStudioStore.getState().handleAiEvent({
      type: 'done',
      turnId: 'turn_1',
      conversationId: 'conv-sess-1',
      timestamp: '2026-12-10T12:00:02Z',
    });

    const sess1Id = useStudioStore.getState().activeAiSessionId!;
    expect(useStudioStore.getState().messages).toHaveLength(2);
    expect(useStudioStore.getState().aiSessions[0].title).toBe('帮我配副歌和弦');
    expect(useStudioStore.getState().meta.conversationId).toBe('conv-sess-1');
    expect(savedMetas.some((x) => x.path === 'scoreA.tymp' && x.meta.aiSessions?.length === 1)).toBe(true);

    // Create a new session -> fresh blank context, old session retained
    useStudioStore.getState().createNewAiSession();
    const sess2Id = useStudioStore.getState().activeAiSessionId!;
    expect(sess2Id).not.toBe(sess1Id);
    expect(useStudioStore.getState().messages).toHaveLength(0);
    expect(useStudioStore.getState().meta.conversationId).toBeUndefined();

    // Prompt #2 in Session 2 MUST NOT send conv-sess-1
    await useStudioStore.getState().sendAiPrompt('写一段前奏琶音');
    expect(chatPayloads[1].conversationId).toBeUndefined();
    useStudioStore.getState().handleAiEvent({
      type: 'done',
      turnId: 'turn_2',
      conversationId: 'conv-sess-2',
      text: '前奏完成',
      timestamp: '2026-12-10T12:01:00Z',
    });

    // Switch back to Session 1 -> restores Session 1 messages & resumes conv-sess-1!
    await useStudioStore.getState().switchAiSession(sess1Id);
    expect(useStudioStore.getState().messages[0].text).toBe('帮我配副歌和弦');
    expect(useStudioStore.getState().meta.conversationId).toBe('conv-sess-1');

    // Reload Score A from persisted meta (simulates app restart) -> BOTH sessions restored!
    const persistedScoreAMeta = structuredClone(useStudioStore.getState().meta);
    useStudioStore.getState().loadOpenedResult({
      path: 'scoreB.tymp',
      content: 'Score B\n',
      sha256: 'sha-b',
      meta: { version: 1 },
      ast: EMPTY_AST,
    });
    expect(useStudioStore.getState().messages).toHaveLength(0);

    useStudioStore.getState().loadOpenedResult({
      path: 'scoreA.tymp',
      content: 'Score A\n',
      sha256: 'sha-a',
      meta: persistedScoreAMeta,
      ast: EMPTY_AST,
    });
    expect(useStudioStore.getState().aiSessions).toHaveLength(2);
    expect(useStudioStore.getState().activeAiSessionId).toBe(sess1Id);
    expect(useStudioStore.getState().messages[0].text).toBe('帮我配副歌和弦');

    // Clear current session -> wipes messages & conversationId immediately
    useStudioStore.getState().clearCurrentAiSession();
    expect(useStudioStore.getState().messages).toHaveLength(0);
    expect(useStudioStore.getState().meta.conversationId).toBeUndefined();
  });

  it('routes background turn events strictly to owning session when user switches view mid-turn', async () => {
    vi.spyOn(api, 'aiChat').mockResolvedValue({ turnId: 'turn_bg' });
    useStudioStore.getState().loadOpenedResult({
      path: 'bg.tymp',
      content: 'BG\n',
      sha256: 'sha-bg',
      meta: { version: 1 },
      ast: EMPTY_AST,
    });

    await useStudioStore.getState().sendAiPrompt('后台任务');
    const sessA = useStudioStore.getState().activeAiSessionId!;

    // User creates/views Session B while turn_bg is still running in Session A!
    useStudioStore.getState().createNewAiSession();
    const sessB = useStudioStore.getState().activeAiSessionId!;
    expect(sessB).not.toBe(sessA);
    expect(useStudioStore.getState().messages).toHaveLength(0);

    // Incoming events for turn_bg MUST update Session A, NEVER Session B!
    useStudioStore.getState().handleAiEvent({
      type: 'delta',
      turnId: 'turn_bg',
      text: '后台流式内容',
      timestamp: '2026-12-10T12:05:00Z',
    });
    useStudioStore.getState().handleAiEvent({
      type: 'done',
      turnId: 'turn_bg',
      timestamp: '2026-12-10T12:05:01Z',
    });

    expect(useStudioStore.getState().messages).toHaveLength(0); // Session B untouched!
    const storedA = useStudioStore.getState().aiSessions.find((x) => x.id === sessA)!;
    expect(storedA.messages.find((m) => m.turnId === 'turn_bg')?.text).toBe('后台流式内容');
    expect(storedA.messages.find((m) => m.turnId === 'turn_bg')?.pending).toBe(false);
    expect(useStudioStore.getState().activeTurnId).toBeNull();
  });

  it('executeAiPlan promotes plan->patch-review but preserves host-unrestricted without downgrading', async () => {
    const perms: string[] = [];
    vi.spyOn(api, 'aiChat').mockImplementation(async (req) => {
      perms.push(req.permission);
      return { turnId: `t_${perms.length}` };
    });
    useStudioStore.getState().loadOpenedResult({
      path: 'plan.tymp',
      content: 'Plan\n',
      sha256: 'sha-p',
      meta: { version: 1 },
      ast: EMPTY_AST,
    });

    const art = { id: 'a1', name: 'plan.md', title: '方案', kind: 'plan', turnId: 't0', conversationId: 'c0', sizeBytes: 100, updatedAt: '2026-12-10T12:00:00Z' };

    // Case 1: in read-only `plan` -> promotes to `patch-review`
    useStudioStore.setState({ permissionMode: 'plan' });
    await useStudioStore.getState().executeAiPlan(art);
    expect(perms[0]).toBe('patch-review');
    useStudioStore.setState({ activeTurnId: null, activeTurnSessionId: null });

    // Case 2: already in `host-unrestricted` -> MUST NOT downgrade!
    useStudioStore.setState({ permissionMode: 'host-unrestricted' });
    await useStudioStore.getState().executeAiPlan(art);
    expect(perms[1]).toBe('host-unrestricted');
    expect(useStudioStore.getState().permissionMode).toBe('host-unrestricted');
  });
});
