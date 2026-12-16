import { buildGridDeleteTx, buildNoteInputTx } from '../../editor/deleteTransaction';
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
  remote: false,
  scope: 'A',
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
  aiRollbackTurn: vi.fn(),
  aiListProposals: vi.fn(),
  aiListTurns: vi.fn(),
  logout: vi.fn(),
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
  desktopExternal: {
    listRecent: vi.fn().mockResolvedValue([]),
    getInitialExternalFile: vi.fn().mockResolvedValue(null),
    pickOpenTymp: vi.fn().mockResolvedValue(null),
    pickSaveAsTymp: vi.fn().mockResolvedValue(null),
  },
  svsApi: {
    status: vi.fn().mockResolvedValue({ available: false, singers: [], presets: [] }),
    installPreset: vi.fn(),
    importZip: vi.fn(),
    deleteSinger: vi.fn(),
    renderPhrase: vi.fn(),
  },
  isWailsDesktop: () => !mockApi.remote,
  engineController: {
    getMode: () => 'remote',
    getActiveScopeKey: () => mockApi.scope,
    clearActiveSessionToken: async () => {},
  },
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
    setVocalConfig: vi.fn(),
    setSvsFetcher: vi.fn(),
    auditionNote: vi.fn(),
    auditionChord: vi.fn(),
  },
}));

import { __resetStoreInternalTimersForTest, useStudioStore } from '../studioStore';

describe('studioStore lifecycle & race condition guards (#2, #3, #4, #8, #9, #11)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.remote = false;
    mockApi.scope = 'A';
    vi.stubGlobal('window', {
      setTimeout: (fn: () => void, ms?: number) => globalThis.setTimeout(fn, ms),
      clearTimeout: (id?: number) => globalThis.clearTimeout(id),
    });
    __resetStoreInternalTimersForTest();
    mockApi.authStatus.mockResolvedValue({ authEnabled: false, authenticated: true });
    mockApi.logout.mockResolvedValue({ ok: true });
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
      auth: null,
      autoSaveSeconds: 3,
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

  const state = useStudioStore.getState;
  function edit() {
    vi.useFakeTimers();
    state().loadOpenedResult(makeFileRes('song.tymp','base','sha0'));
    state().setContentRaw('v1');
  }

  it.each([false,true])('ignores the save broadcast before and after the autosave ACK (continued typing: %s)', async continued => {
    edit();
    const saving = makeDeferred<{ok:boolean;sha256:string}>();
    mockApi.saveFile.mockReturnValueOnce(saving.promise);
    await vi.advanceTimersByTimeAsync(3000);
    const before = state().toast;
    const early = state().applyExternalReload('song.tymp','save','sha1');
    if (continued) state().setContentRaw('v2');
    saving.resolve({ok:true,sha256:'sha1'});
    await early;
    await state().applyExternalReload('song.tymp','save','sha1');
    expect(state().toast).toBe(before);
    expect(mockApi.openFile).not.toHaveBeenCalled();
    expect(state().savedSha).toBe('sha1');
    expect(state().content).toBe(continued ? 'v2' : 'v1');
    expect(state().dirty).toBe(continued);
  });

  it('keeps a different writer’s save warning while retaining newer edits', async () => {
    edit();
    const saving = makeDeferred<{ok:boolean;sha256:string}>();
    mockApi.saveFile.mockReturnValueOnce(saving.promise);
    const pending = state().saveCurrentFile('autosave');
    state().setContentRaw('v2');
    const event = state().applyExternalReload('song.tymp','save','other');
    saving.resolve({ok:true,sha256:'sha1'});
    await Promise.all([pending,event]);
    expect(state().toast?.text).toContain('已被外部');
    expect(state().content).toBe('v2');
    expect(state().dirty).toBe(true);
    expect(state().savedSha).toBe('sha1');
  });

  it('still reloads another writer’s saved version on a clean buffer', async () => {
    state().loadOpenedResult(makeFileRes('song.tymp','base','sha0'));
    mockApi.openFile.mockResolvedValueOnce(makeFileRes('song.tymp','other','sha2'));
    await state().applyExternalReload('song.tymp','save','sha2');
    expect(state().content).toBe('other');
    expect(state().savedSha).toBe('sha2');
  });

  it('debounces text only and serializes a manual save behind the current request', async () => {
    edit();
    const one = makeDeferred<{ok:boolean;sha256:string}>();
    mockApi.saveFile.mockReturnValueOnce(one.promise).mockResolvedValueOnce({ok:true,sha256:'sha3'});
    await vi.advanceTimersByTimeAsync(2500);
    state().setContentRaw('v2');
    await vi.advanceTimersByTimeAsync(2800);
    state().setCaret({line:1,col:3});
    expect(mockApi.saveFile).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(mockApi.saveFile).toHaveBeenCalledWith('song.tymp','v2','autosave',expect.objectContaining({expectedSha256:'sha0'}));
    state().setContentRaw('v3');
    const manual = state().saveCurrentFile();
    expect(mockApi.saveFile).toHaveBeenCalledTimes(1);
    one.resolve({ok:true,sha256:'sha2'});
    expect(await manual).toBe(true);
    expect(mockApi.saveFile).toHaveBeenLastCalledWith('song.tymp','v3','manual',expect.objectContaining({expectedSha256:'sha2'}));
    await vi.advanceTimersByTimeAsync(10000);
    expect(mockApi.saveFile).toHaveBeenCalledTimes(2);
    expect(state().dirty).toBe(false);
  });
  it('cancels disabled and stale timers and saves on background with queued status', async () => {
    edit();
    state().setAutoSaveSeconds(0);
    state().saveInBackground();
    await vi.advanceTimersByTimeAsync(8000);
    state().setAutoSaveSeconds(1);
    state().loadOpenedResult(makeFileRes('other.tymp','base','sha1'));
    await vi.advanceTimersByTimeAsync(8000);
    expect(mockApi.saveFile).not.toHaveBeenCalled();
    mockApi.saveFile.mockResolvedValueOnce({ok:true,sha256:'sha2',queued:true});
    state().setContentRaw('latest');
    state().saveInBackground();
    await vi.advanceTimersByTimeAsync(5000);
    expect(mockApi.saveFile).toHaveBeenCalledTimes(1);
    expect(state().saveState).toBe('已本地保存，等待同步');
  });
  it('never forces or repeatedly retries a cancelled autosave conflict', async () => {
    edit();
    mockApi.saveFile.mockRejectedValueOnce(Object.assign(new Error('changed'), {status:409,code:'conflict'}));
    await vi.advanceTimersByTimeAsync(3100);
    expect(state().saveConflict?.reason).toBe('autosave');
    await state().resolveSaveConflict('cancel');
    state().setContentRaw('v2');
    await vi.advanceTimersByTimeAsync(10000);
    expect(state().dirty).toBe(true);
    expect(mockApi.saveFile).toHaveBeenCalledTimes(1);
    expect(mockApi.saveFile.mock.calls[0][3].force).toBeFalsy();
  });
  it('isolates recovery by node, user, workspace and path and compares the remote baseline', async () => {
    const data = new Map<string,string>();
    vi.stubGlobal('sessionStorage',{getItem:(k:string)=>data.get(k),setItem:(k:string,v:string)=>data.set(k,v),removeItem:(k:string)=>data.delete(k)});
    mockApi.remote = true;
    const user = (username: string) => useStudioStore.setState({ auth: { username, authenticated:true } as NonNullable<ReturnType<typeof state>['auth']> });
    user('alice');
    edit();
    mockApi.saveFile.mockRejectedValueOnce(new Error('offline'));
    await vi.advanceTimersByTimeAsync(3100);
    expect(state().saveState).toBe('保存失败');
    expect(state().dirty).toBe(true);
    const load = () => state().loadOpenedResult(makeFileRes('song.tymp','other','other-sha'));
    mockApi.scope = 'B';
    load();
    expect(state().content).toBe('other');
    mockApi.scope = 'A';
    user('bob');
    load();
    expect(state().content).toBe('other');
    user('alice');
    load();
    expect(state().content).toBe('v1');
    expect(state().saveConflict?.reason).toBe('recovery');
    await vi.advanceTimersByTimeAsync(5000);
    expect(mockApi.saveFile).toHaveBeenCalledTimes(1);
    mockApi.openFile.mockResolvedValueOnce(makeFileRes('song.tymp','other','other-sha'));
    await state().resolveSaveConflict('reload');
    expect(state().content).toBe('other');
  });
  it('unmounts expired account data even when the next workspace is empty and storage is full', async () => {
    mockApi.remote = true;
    vi.stubGlobal('sessionStorage', { setItem() { throw new Error('quota'); }, getItem: () => null });
    const auth = { username:'alice', authenticated:true, authEnabled:true };
    useStudioStore.setState({auth:auth as NonNullable<ReturnType<typeof state>['auth']>});
    edit();
    await state().handleSessionExpired('expired');
    expect(state().filePath).toBe('');
    expect(state().content).toBe('');
    expect(state().undoStack).toHaveLength(0);
    mockApi.authStatus.mockResolvedValueOnce({...auth,username:'bob'});
    await state().boot();
    expect(state().content).toBe('');
    const load = () => state().loadOpenedResult(makeFileRes('song.tymp','base','sha0'));
    load();
    expect(state().content).toBe('base');
    useStudioStore.setState({auth:auth as NonNullable<ReturnType<typeof state>['auth']>});
    load();
    expect(state().content).toBe('v1');
    expect(state().dirty).toBe(true);
    expect(state().saveConflict).toBeNull();
  });
  it('guards external workspace changes while dirty', async () => {
    edit();
    const pending = state().handleWorkspaceChangedExternal('/ws2');
    expect(state().unsavedPrompt).toBeTruthy();
    state().resolveUnsavedPrompt('cancel');
    await pending;
    expect(state().content).toBe('v1');
    expect(state().dirty).toBe(true);
  });
  it('keeps the original syllable through autosave, refill, undo and redo', async () => {
    vi.useFakeTimers();
    const file = makeFileRes('spring.tymp','>4        ||1 2 3 4\n/*lyric*/ ||春风又来','old');
    file.ast.voices = [{line:1,notes:[{originKind:0,lyricSlot:1,srcCol:2}],lyricLines:[2],
      auxAboveLines:[],auxBelowLines:[]}] as unknown as AstResponse['voices'];
    state().loadOpenedResult(file);
    const caret = {line:1,col:2};
    mockApi.saveFile.mockResolvedValueOnce({ok:true,sha256:'new'});
    const {tx} = buildGridDeleteTx(file.content,file.ast,{kind:'delete',cascadeDelete:true,
      ranges:[{line:1,colStart:2,colEnd:3}],prevCaret:caret,nextCaret:caret});
    await state().commitTransaction(tx);
    await vi.advanceTimersByTimeAsync(3200);
    expect(state().dirty).toBe(false);
    expect(state().content).toContain('春又来');
    state().setCaret({line:1,col:4});
    state().setCaret(caret);
    await state().commitTransaction(buildNoteInputTx(state().content,state().ast!,caret,'6',10,true,[],state().undoStack.at(-1)));
    const expected = file.content.replace('1 2','1 6');
    expect(state().content).toBe(expected);
    state().undo();
    expect(state().content).toContain('春又来');
    expect(state().dirty).toBe(false);
    state().redo();
    expect(state().content).toBe(expected);
  });

  it('restores sparse drafts and caret in the same undo/redo operation', async () => {
    vi.useFakeTimers();
    const draft = {voiceLine:1,col:0,slot:0,text:'词'};
    state().loadOpenedResult({...makeFileRes('song.tymp','1','sha0'),meta:{version:1,lyricDrafts:[draft]}});
    await state().commitTransaction({ label:'删列',ops:[{kind:'set_line',line:1,text:' '}],
      nextDrafts:[],prevCaret:{line:1,col:1},nextCaret:{line:1,col:0} });
    expect(state().meta.lyricDrafts).toEqual([]);
    state().undo();
    expect(state().meta.lyricDrafts).toEqual([draft]);
    expect(state().caret.col).toBe(1);
    state().redo();
    expect(state().meta.lyricDrafts).toEqual([]);
    expect(state().caret.col).toBe(0);
  });

  it('P0-5: logoutAccount guards unsaved changes, clears active document/files/AI sessions, and logs out', async () => {
    state().loadOpenedResult(makeFileRes('secretA.tymp', 'Secret Content A', 'shaA'));
    state().setContentRaw('Secret Unsaved Edit A', 'edit');
    useStudioStore.setState({
      files: [{ name: 'secretA.tymp', path: 'secretA.tymp', isDir: false, isScore: true, size: 16, modTime: '' }],
      messages: [{ id: 'm1', role: 'user', text: 'private prompt', thoughts: [], tools: [], timestamp: '' }],
    });

    // 1) Cancelling unsaved prompt MUST abort logout and preserve document!
    const pCancel = state().logoutAccount();
    await Promise.resolve();
    expect(state().unsavedPrompt).toBeTruthy();
    state().resolveUnsavedPrompt('cancel');
    expect(await pCancel).toBe(false);
    expect(mockApi.logout).not.toHaveBeenCalled();
    expect(state().filePath).toBe('secretA.tymp');

    // 2) Choosing discard MUST unload active doc, clear files/messages, call api.logout & refreshAuth!
    mockApi.authStatus.mockResolvedValueOnce({ authEnabled: true, authenticated: false });
    const pDiscard = state().logoutAccount();
    await Promise.resolve();
    state().resolveUnsavedPrompt('discard');
    expect(await pDiscard).toBe(true);
    expect(mockApi.logout).toHaveBeenCalledTimes(1);
    expect(state().filePath).toBe('');
    expect(state().content).toBe('');
    expect(state().files).toEqual([]);
    expect(state().messages).toEqual([]);
    expect(state().aiSessions).toEqual([]);
    expect(state().auth?.authenticated).toBe(false);
  });

  it('P1-17: rollbackTurn updates savedSha and refuses to overwrite doc switched during async parseAST', async () => {
    state().loadOpenedResult(makeFileRes('a.tymp', 'after-ai', 'sha-after'));
    useStudioStore.setState({
      turns: [{
        turnId: 't1', filePath: 'a.tymp', permission: 'workspace-auto', prompt: 'p',
        startedAt: '', beforeText: 'before-ai', changed: true, rolledBack: false,
      }],
    });

    // Case 1: Clean rollback updates savedSha to tr.afterSha256 and pushes Undo entry
    mockApi.aiRollbackTurn.mockResolvedValueOnce({
      turnId: 't1', filePath: 'a.tymp', beforeText: 'before-ai', afterSha256: 'sha-before',
      permission: 'workspace-auto', prompt: 'p', startedAt: '', changed: true, rolledBack: true,
    });
    await state().rollbackTurn('t1');
    expect(state().content).toBe('before-ai');
    expect(state().savedSha).toBe('sha-before');
    expect(state().dirty).toBe(false);
    expect(state().undoStack.at(-1)?.label).toBe('AI 回滚');

    // Case 2: Switching to b.tymp while parseAST is pending MUST NOT overwrite b.tymp!
    state().loadOpenedResult(makeFileRes('a.tymp', 'after-ai-2', 'sha-after-2'));
    useStudioStore.setState({
      turns: [{
        turnId: 't2', filePath: 'a.tymp', permission: 'workspace-auto', prompt: 'p',
        startedAt: '', beforeText: 'before-ai-2', changed: true, rolledBack: false,
      }],
    });
    const parseDef = makeDeferred<AstResponse>();
    mockApi.aiRollbackTurn.mockResolvedValueOnce({
      turnId: 't2', filePath: 'a.tymp', beforeText: 'before-ai-2', afterSha256: 'sha-before-2',
      permission: 'workspace-auto', prompt: 'p', startedAt: '', changed: true, rolledBack: true,
    });
    mockApi.parseAST.mockImplementationOnce(() => parseDef.promise);
    const rbPromise = state().rollbackTurn('t2');
    await Promise.resolve();
    await Promise.resolve();
    state().loadOpenedResult(makeFileRes('b.tymp', 'song-B-intact', 'sha-B'));
    parseDef.resolve(stubAst('before-ai-2'));
    await rbPromise;
    expect(state().filePath).toBe('b.tymp');
    expect(state().content).toBe('song-B-intact');
    expect(state().savedSha).toBe('sha-B');
  });

  it('P2-16: handleAiEvent drops cross-score WS events and in-flight events after score switch', () => {
    state().loadOpenedResult(makeFileRes('songA.tymp', 'A', 'shaA'));
    state().handleAiEvent({
      type: 'delta',
      turnId: 'turn-other-score',
      filePath: 'songB.tymp',
      text: 'should NOT pollute songA!',
      timestamp: new Date().toISOString(),
    });
    expect(state().messages).toEqual([]);
    expect(state().aiSessions.every((s) => s.messages.length === 0)).toBe(true);
  });

  it('P2-17: applyExternalReload ignores delayed self-saved SHA1 echo after rapid SHA2 save', async () => {
    state().loadOpenedResult(makeFileRes('fast.tymp', 'v0', 'sha0'));
    state().setContentRaw('v1', 'e1');
    mockApi.saveFile.mockResolvedValueOnce({ ok: true, sha256: 'sha1' });
    await state().saveCurrentFile('manual');
    state().setContentRaw('v2', 'e2');
    mockApi.saveFile.mockResolvedValueOnce({ ok: true, sha256: 'sha2' });
    await state().saveCurrentFile('manual');
    state().setContentRaw('v3-unsaved', 'e3');

    // Delayed WS save echo for SHA1 arrives after SHA2 succeeded -> MUST be silently ignored (no toast/reload)!
    const prevToastId = state().toast?.id ?? 0;
    await state().applyExternalReload('fast.tymp', 'save', 'sha1');
    expect(mockApi.openFile).not.toHaveBeenCalled();
    expect(state().toast?.id ?? 0).toBe(prevToastId);

    // Genuine external SHA triggers warning while keeping unsaved buffer!
    await state().applyExternalReload('fast.tymp', 'save', 'sha-external-other');
    expect(state().toast?.kind).toBe('warn');
    expect(state().content).toBe('v3-unsaved');
  });
});
