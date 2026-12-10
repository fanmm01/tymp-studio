import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AstResponse, FileReadResult, PatchProposal, ProjectMeta } from '../../api/types';

function makeDeferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function stubAst(title: string): AstResponse {
  return {
    version: 1,
    headWidth: 10,
    parseMs: 0.1,
    works: [{ index: 0, title, author: 'T', maxCol: 16, maxMeasure: 1 }],
    groups: [{ index: 0, work: 0, headLine: 4, tailLine: 6, accompSplitLine: 0 }],
    timeSegs: [
      { work: 0, group: 0, startCol: 0, measureBase: 1, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 120 },
    ],
    rows: [],
    voices: [],
    chords: [],
    marks: [],
    directions: [],
    diagnostics: [],
  };
}

const emptyMeta: ProjectMeta = {
  version: 1,
  lyricDrafts: [],
  mixer: {},
  pitchMode: 'octave-band',
  auxMode: 'auto',
};

function makeFileRes(path: string, content: string, sha256: string, title = path): FileReadResult {
  return { path, content, sha256, meta: { ...emptyMeta }, ast: stubAst(title) };
}

const mockApi = vi.hoisted(() => ({
  authStatus: vi.fn(),
  openFile: vi.fn(),
  saveFile: vi.fn(),
  saveMeta: vi.fn(),
  parseAST: vi.fn(),
  listFiles: vi.fn(),
  instruments: vi.fn(),
  systemInfo: vi.fn(),
  pickWorkspaceDirDesktop: vi.fn(),
  aiChat: vi.fn(),
  aiModels: vi.fn(),
  aiAcceptProposal: vi.fn(),
  aiListProposals: vi.fn(),
  aiListTurns: vi.fn(),
}));

vi.mock('../../api/client', () => ({
  api: mockApi,
  desktopCloud: {
    aiStatus: vi.fn(),
    aiModels: vi.fn(),
    aiStream: vi.fn().mockResolvedValue({ ok: true, active: false }),
    aiChat: vi.fn(),
    aiKill: vi.fn(),
    aiElevate: vi.fn(),
    aiAcceptProposal: vi.fn(),
    aiRejectProposal: vi.fn(),
    aiRollbackTurn: vi.fn(),
    redeemInvite: vi.fn(),
  },
  isWailsDesktop: () => true,
}));

vi.mock('../../audio/AudioEngine', () => ({
  audioEngine: {
    stop: vi.fn(),
    play: vi.fn(),
    setCallbacks: vi.fn(),
    setTempoScale: vi.fn(),
    setLoop: vi.fn(),
    setMetronome: vi.fn(),
    setMixer: vi.fn(),
    auditionNote: vi.fn(),
    auditionChord: vi.fn(),
  },
}));

import { __resetStoreInternalTimersForTest, useStudioStore } from '../studioStore';

describe('studioStore lifecycle & race condition guards (#2, #3, #4, #8, #9, #11)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('window', {
      setTimeout: (fn: () => void, ms?: number) => globalThis.setTimeout(fn, ms),
      clearTimeout: (id?: number) => globalThis.clearTimeout(id),
    });
    __resetStoreInternalTimersForTest();
    mockApi.authStatus.mockResolvedValue({ authEnabled: false, authenticated: true });
    mockApi.saveMeta.mockResolvedValue({ ok: true });
    mockApi.parseAST.mockImplementation(async (c: string) => stubAst(c.slice(0, 12)));
    mockApi.listFiles.mockResolvedValue([]);
    mockApi.instruments.mockResolvedValue({ prototypes: [] });
    mockApi.aiModels.mockResolvedValue({ models: [], defaultModel: '', lastUsedModel: '' });
    mockApi.aiListProposals.mockResolvedValue([]);
    mockApi.aiListTurns.mockResolvedValue([]);
    const sys1 = {
      version: '1.0',
      mode: 'desktop' as const,
      workspaceRoot: '/ws1',
      authEnabled: false,
      allowAiFullAccess: false,
      capabilities: { museScore4Path: '', hasMuseScore4: false, browserPath: '', hasJianpuPdf: false, hasSvpC: true },
      soundFont: { name: '', path: '', size: 0, found: false },
      ai: { hasAgy: false, agyPath: '', allowAiFullAccess: false },
      sv2BridgeDir: '',
    };
    mockApi.systemInfo.mockResolvedValue(sys1);
    useStudioStore.setState({
      system: sys1,
      filePath: '',
      content: '',
      savedContent: '',
      savedSha: '',
      dirty: false,
      ast: null,
      undoStack: [],
      redoStack: [],
      unsavedPrompt: null,
      saveConflict: null,
      proposals: [],
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    __resetStoreInternalTimersForTest();
  });

  it('#2 keeps dirty=true when editing during an in-flight save, and ignores stale save after file switch', async () => {
    useStudioStore.getState().loadOpenedResult(makeFileRes('a.tymp', 'v0', 'sha0'));
    useStudioStore.getState().setContentRaw('v1', 'edit1');
    const saveDef = makeDeferred<{ ok: boolean; sha256: string }>();
    mockApi.saveFile.mockReturnValueOnce(saveDef.promise);

    const pSave = useStudioStore.getState().saveCurrentFile('manual');
    // User keeps typing BEFORE save returns
    useStudioStore.getState().setContentRaw('v2', 'edit2');
    saveDef.resolve({ ok: true, sha256: 'sha1' });
    await pSave;

    const st = useStudioStore.getState();
    expect(st.content).toBe('v2');
    expect(st.savedContent).toBe('v1');
    expect(st.savedSha).toBe('sha1');
    expect(st.dirty).toBe(true);

    // Now start save on a.tymp, force-switch to b.tymp before response arrives
    const saveDef2 = makeDeferred<{ ok: boolean; sha256: string }>();
    mockApi.saveFile.mockReturnValueOnce(saveDef2.promise);
    const pSave2 = useStudioStore.getState().saveCurrentFile('manual');
    useStudioStore.getState().loadOpenedResult(makeFileRes('b.tymp', 'B-content', 'shaB'));
    saveDef2.resolve({ ok: true, sha256: 'sha2' });
    await pSave2;

    const st2 = useStudioStore.getState();
    expect(st2.filePath).toBe('b.tymp');
    expect(st2.savedContent).toBe('B-content');
    expect(st2.savedSha).toBe('shaB');
    expect(st2.dirty).toBe(false);
  });

  it('#3 prompts before discarding unsaved edits and preserves 3-item undoStack on cancel', async () => {
    useStudioStore.getState().loadOpenedResult(makeFileRes('a.tymp', 'v0', 'sha0'));
    useStudioStore.getState().setContentRaw('v1', 'e1');
    useStudioStore.getState().setContentRaw('v2', 'e2');
    useStudioStore.getState().setContentRaw('v3', 'e3');
    expect(useStudioStore.getState().dirty).toBe(true);
    expect(useStudioStore.getState().undoStack).toHaveLength(3);

    const openPromise = useStudioStore.getState().openFile('b.tymp');
    await Promise.resolve();
    expect(useStudioStore.getState().unsavedPrompt).not.toBeNull();
    useStudioStore.getState().resolveUnsavedPrompt('cancel');
    const opened = await openPromise;

    expect(opened).toBe(false);
    expect(mockApi.openFile).not.toHaveBeenCalled();
    expect(useStudioStore.getState().filePath).toBe('a.tymp');
    expect(useStudioStore.getState().content).toBe('v3');
    expect(useStudioStore.getState().undoStack).toHaveLength(3);

    // Choosing discard opens b.tymp
    mockApi.openFile.mockResolvedValueOnce(makeFileRes('b.tymp', 'B0', 'shaB0'));
    const openPromise2 = useStudioStore.getState().openFile('b.tymp');
    await Promise.resolve();
    useStudioStore.getState().resolveUnsavedPrompt('discard');
    const opened2 = await openPromise2;
    expect(opened2).toBe(true);
    expect(useStudioStore.getState().filePath).toBe('b.tymp');
  });

  it('#4 clears active document when switching to an empty workspace', async () => {
    useStudioStore.getState().loadOpenedResult(makeFileRes('old.tymp', 'OLD', 'shaOld'));
    mockApi.pickWorkspaceDirDesktop.mockResolvedValueOnce('/ws-empty');
    mockApi.systemInfo.mockResolvedValueOnce({
      ...useStudioStore.getState().system!,
      workspaceRoot: '/ws-empty',
    });
    mockApi.listFiles.mockResolvedValueOnce([]);

    await useStudioStore.getState().switchWorkspaceDesktop();

    const st = useStudioStore.getState();
    expect(st.system?.workspaceRoot).toBe('/ws-empty');
    expect(st.filePath).toBe('');
    expect(st.content).toBe('');
    expect(st.savedContent).toBe('');
    expect(st.savedSha).toBe('');
    expect(st.ast).toBeNull();
    expect(st.undoStack).toHaveLength(0);
    expect(st.dirty).toBe(false);
  });

  it('#8 ignores delayed AST parse response from previous file B after opening file C', async () => {
    vi.useFakeTimers();
    useStudioStore.getState().loadOpenedResult(makeFileRes('B.tymp', 'B-init', 'shaB', 'TITLE_B'));
    const parseB = makeDeferred<AstResponse>();
    mockApi.parseAST.mockReturnValueOnce(parseB.promise);

    // Trigger debounced parse on B
    useStudioStore.getState().setContentRaw('B-edited', 'editB');
    await vi.advanceTimersByTimeAsync(200);
    expect(mockApi.parseAST).toHaveBeenCalledTimes(1);

    // Switch to C before B's parse resolves
    useStudioStore.getState().loadOpenedResult(makeFileRes('C.tymp', 'C-init', 'shaC', 'TITLE_C'));
    parseB.resolve(stubAst('STALE_TITLE_B'));
    await Promise.resolve();
    await Promise.resolve();

    const st = useStudioStore.getState();
    expect(st.filePath).toBe('C.tymp');
    expect(st.ast?.works[0].title).toBe('TITLE_C');
  });

  it('#11 saves sidecar metadata for BOTH file A and file B when switching within 450 ms', async () => {
    vi.useFakeTimers();
    useStudioStore.getState().loadOpenedResult(makeFileRes('A.tymp', 'A0', 'shaA'));
    useStudioStore.getState().updateLyricDrafts([{ voiceLine: 5, slot: 0, col: 0, text: '风' }]);

    // Within 100ms (< 450ms debounce), open B and edit its drafts
    await vi.advanceTimersByTimeAsync(100);
    mockApi.openFile.mockResolvedValueOnce(makeFileRes('B.tymp', 'B0', 'shaB'));
    await useStudioStore.getState().openFile('B.tymp', { force: true });
    useStudioStore.getState().updateLyricDrafts([{ voiceLine: 5, slot: 0, col: 0, text: '雨' }]);

    await vi.advanceTimersByTimeAsync(600);

    const savedPaths = mockApi.saveMeta.mock.calls.map((c) => c[0]);
    expect(savedPaths).toContain('A.tymp');
    expect(savedPaths).toContain('B.tymp');
  });

  it('#9 opens saveConflict modal on 409 and retries with force:true on overwrite', async () => {
    useStudioStore.getState().loadOpenedResult(makeFileRes('doc.tymp', 'v0', 'sha0'));
    useStudioStore.getState().setContentRaw('v1', 'edit');
    mockApi.saveFile
      .mockRejectedValueOnce(
        Object.assign(new Error('conflict'), {
          status: 409,
          code: 'conflict',
          expectedSha256: 'sha0',
          currentSha256: 'sha-remote',
        })
      )
      .mockResolvedValueOnce({ ok: true, sha256: 'sha-forced' });

    const pSave = useStudioStore.getState().saveCurrentFile('manual');
    await Promise.resolve();
    await Promise.resolve();
    expect(useStudioStore.getState().saveConflict?.currentSha256).toBe('sha-remote');

    await useStudioStore.getState().resolveSaveConflict('overwrite');
    const ok = await pSave;
    expect(ok).toBe(true);
    expect(mockApi.saveFile).toHaveBeenLastCalledWith(
      'doc.tymp',
      'v1',
      'manual',
      expect.objectContaining({ force: true })
    );
    expect(useStudioStore.getState().savedSha).toBe('sha-forced');
    expect(useStudioStore.getState().dirty).toBe(false);
  });

  it('updates savedSha after acceptProposal so subsequent save uses new baseline', async () => {
    useStudioStore.getState().loadOpenedResult(makeFileRes('ai.tymp', 'v0', 'sha0'));
    const prop: PatchProposal = {
      id: 'p1',
      turnId: 't1',
      filePath: 'ai.tymp',
      explanation: 'AI edit',
      originalText: 'v0',
      proposedText: 'v-ai',
      status: 'pending',
      createdAt: '',
      workspaceRoot: '/ws1',
      baseSha256: 'sha0',
    };
    useStudioStore.setState({ proposals: [prop] });
    mockApi.aiAcceptProposal.mockResolvedValueOnce({ ...prop, status: 'accepted', afterSha256: 'sha-ai' });
    mockApi.aiListProposals.mockResolvedValueOnce([{ ...prop, status: 'accepted', afterSha256: 'sha-ai' }]);
    mockApi.aiListTurns.mockResolvedValueOnce([]);

    await useStudioStore.getState().acceptProposal('p1');
    expect(useStudioStore.getState().savedSha).toBe('sha-ai');
    expect(useStudioStore.getState().content).toBe('v-ai');
    expect(useStudioStore.getState().dirty).toBe(false);
  });

  it('#4 guardUnsavedChanges cancels dirty backend/mode switch and preserves buffer & undo stack', async () => {
    useStudioStore.getState().loadOpenedResult(makeFileRes('unsaved.tymp', 'v0', 'sha0'));
    useStudioStore.getState().setContentRaw('v-edited-locally');
    useStudioStore.setState({
      undoStack: [{ label: 'edit', ops: [], prevContent: 'v0', nextContent: 'v-edited-locally', prevCaret: { line: 1, col: 0 }, nextCaret: { line: 1, col: 1 } } as never],
    });

    const pGuard = useStudioStore.getState().guardUnsavedChanges('切换到离线模式');
    expect(useStudioStore.getState().unsavedPrompt?.actionLabel).toBe('切换到离线模式');
    await useStudioStore.getState().resolveUnsavedPrompt('cancel');
    const proceed = await pGuard;

    expect(proceed).toBe(false);
    expect(useStudioStore.getState().filePath).toBe('unsaved.tymp');
    expect(useStudioStore.getState().content).toBe('v-edited-locally');
    expect(useStudioStore.getState().dirty).toBe(true);
    expect(useStudioStore.getState().undoStack.length).toBe(1);
  });

  it('#7 boot() still loads files when optional instruments() returns 500 on --core none server', async () => {
    mockApi.instruments.mockRejectedValueOnce(new Error('exec: no command'));
    mockApi.listFiles.mockResolvedValueOnce([{ path: 'song.tymp', name: 'song.tymp', size: 10, mtime: 1 }]);
    mockApi.openFile.mockResolvedValueOnce(makeFileRes('song.tymp', 'v0', 'sha0'));

    await useStudioStore.getState().boot();
    expect(useStudioStore.getState().files.map((f) => f.path)).toEqual(['song.tymp']);
    expect(useStudioStore.getState().filePath).toBe('song.tymp');
    expect(useStudioStore.getState().booted).toBe(true);
  });

  it('#10 & #11 merges fast WS delta+done arriving BEFORE /ai/chat HTTP response without duplicate bubble or fake model', async () => {
    useStudioStore.getState().loadOpenedResult(makeFileRes('ai.tymp', 'v0', 'sha0'));
    const prevSys = useStudioStore.getState().system;
    useStudioStore.setState({
      messages: [],
      activeTurnId: null,
      aiModel: 'gemini-4-neon-high',
      system: prevSys ? { ...prevSys, ai: { ...prevSys.ai, hasAgy: true, agyPath: 'agy' } } : prevSys,
    });

    const deferredChat = makeDeferred<{ turnId: string }>();
    mockApi.aiChat.mockReturnValueOnce(deferredChat.promise);

    const pSend = useStudioStore.getState().sendAiPrompt('配和声');
    await Promise.resolve();

    // Fast WS stream finishes BEFORE HTTP /ai/chat returns (and does NOT report a model!)
    useStudioStore.getState().handleAiEvent({
      type: 'delta',
      turnId: 'turn-fast-1',
      text: '已完成建议',
      timestamp: new Date().toISOString(),
    });
    useStudioStore.getState().handleAiEvent({
      type: 'done',
      turnId: 'turn-fast-1',
      timestamp: new Date().toISOString(),
    });

    deferredChat.resolve({ turnId: 'turn-fast-1' });
    await pSend;

    const st = useStudioStore.getState();
    const aiMsgs = st.messages.filter((m) => m.role === 'ai' && m.turnId === 'turn-fast-1');
    expect(aiMsgs.length).toBe(1);
    expect(aiMsgs[0].text).toBe('已完成建议');
    expect(aiMsgs[0].pending).toBe(false);
    expect(aiMsgs[0].requestedModel).toBe('gemini-4-neon-high');
    expect(aiMsgs[0].model).toBeUndefined(); // never fakes requestedModel as confirmed runtime model!
    expect(st.activeTurnId).toBeNull(); // never re-locks activeTurnId!
  });

  it('#12 typing during in-flight acceptProposal preserves newer manual edits and keeps dirty=true', async () => {
    useStudioStore.getState().loadOpenedResult(makeFileRes('ai.tymp', 'v0', 'sha0'));
    const prop: PatchProposal = {
      id: 'p-race',
      turnId: 't-race',
      filePath: 'ai.tymp',
      explanation: 'AI edit',
      originalText: 'v0',
      proposedText: 'v-ai-patch',
      status: 'pending',
      createdAt: '',
      workspaceRoot: '/ws1',
      baseSha256: 'sha0',
    };
    useStudioStore.setState({ proposals: [prop] });

    const deferredAccept = makeDeferred<PatchProposal>();
    mockApi.aiAcceptProposal.mockReturnValueOnce(deferredAccept.promise);
    mockApi.aiListProposals.mockResolvedValueOnce([{ ...prop, status: 'accepted', afterSha256: 'sha-ai' }]);
    mockApi.aiListTurns.mockResolvedValueOnce([]);

    const pAccept = useStudioStore.getState().acceptProposal('p-race');
    await Promise.resolve();

    // User continues typing while approval HTTP request is still in flight!
    useStudioStore.getState().setContentRaw('v-user-typed-during-accept');

    deferredAccept.resolve({ ...prop, status: 'accepted', afterSha256: 'sha-ai' });
    await pAccept;

    const st = useStudioStore.getState();
    expect(st.content).toBe('v-user-typed-during-accept');
    expect(st.savedContent).toBe('v-ai-patch');
    expect(st.dirty).toBe(true);
    // Keep pre-accept savedSha ('sha0') so next manual save hits 409 CAS instead of silently clobbering server's accepted AI patch!
    expect(st.savedSha).toBe('sha0');
    expect(st.toast?.kind).toBe('warn');
  });

  it('advances caret on no-op commitTransaction (consecutive Backspace across spaces) without pushing undo or calling parseAST', async () => {
    const score = 'LV        ||1   2   |';
    useStudioStore.getState().loadOpenedResult(makeFileRes('bs.tymp', score, 'sha0'));
    useStudioStore.setState({ caret: { line: 1, col: 5 }, undoStack: [] });
    mockApi.parseAST.mockClear();

    // 1st backspace deletes '2' at col 4 -> content changes, caret -> 4
    await useStudioStore.getState().commitTransaction({
      label: '退格删除',
      ops: [{ kind: 'splice_music', line: 1, start: 4, deleteCount: 1, insert: ' ', headWidth: 10 }],
      prevCaret: { line: 1, col: 5 },
      nextCaret: { line: 1, col: 4 },
    });
    expect(useStudioStore.getState().content).toBe('LV        ||1       |');
    expect(useStudioStore.getState().caret).toEqual({ line: 1, col: 4 });
    expect(useStudioStore.getState().undoStack.length).toBe(1);
    expect(mockApi.parseAST).toHaveBeenCalledTimes(1);

    // 2nd backspace hits space at col 3 (next === st.content) -> MUST still advance caret to 3!
    await useStudioStore.getState().commitTransaction({
      label: '退格删除',
      ops: [{ kind: 'splice_music', line: 1, start: 3, deleteCount: 1, insert: ' ', headWidth: 10 }],
      prevCaret: { line: 1, col: 4 },
      nextCaret: { line: 1, col: 3 },
    });
    expect(useStudioStore.getState().caret).toEqual({ line: 1, col: 3 });
    expect(useStudioStore.getState().undoStack.length).toBe(1); // no dummy undo entry
    expect(mockApi.parseAST).toHaveBeenCalledTimes(1); // no redundant parseAST
  });

  it('refreshSystemInfo updates ai.hasAgy after transient offline fallback', async () => {
    expect(useStudioStore.getState().system?.ai.hasAgy).toBe(false);
    mockApi.systemInfo.mockResolvedValueOnce({
      ...useStudioStore.getState().system!,
      ai: { hasAgy: true, agyPath: '/usr/local/bin/agy', allowAiFullAccess: false, defaultModel: 'gemini-4-neon-high' },
    });
    await useStudioStore.getState().refreshSystemInfo();
    expect(useStudioStore.getState().system?.ai.hasAgy).toBe(true);
    expect(useStudioStore.getState().aiDefaultModel).toBe('gemini-4-neon-high');
  });
});
