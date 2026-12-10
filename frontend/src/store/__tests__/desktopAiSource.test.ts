import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, desktopCloud } from '../../api/client';
import type { DesktopCloudAiStatus, DesktopCloudStatus, SystemInfo } from '../../api/types';
import { useStudioStore } from '../studioStore';

function installMemoryStorage() {
  const map = new Map<string, string>();
  const storage = {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => {
      map.delete(k);
    },
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
  };
  vi.stubGlobal('localStorage', storage);
  return map;
}

function makeSystem(hasAgy: boolean): SystemInfo {
  return {
    version: '1.0.0',
    mode: 'desktop',
    workspaceRoot: 'D:/ws',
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
    ai: {
      hasAgy,
      agyPath: hasAgy ? 'C:/agy/agy.exe' : '',
      allowAiFullAccess: true,
    },
    sv2BridgeDir: '',
  };
}

function makeCloudStatus(overrides: Partial<DesktopCloudStatus> = {}): DesktopCloudStatus {
  return {
    enabled: false,
    autoSyncOnSave: true,
    serverUrl: 'http://154.8.155.71:27865',
    connected: true,
    username: 'alice',
    role: 'user',
    aiAccess: true,
    aiInviteConfigured: true,
    syncing: false,
    conflicts: [],
    trackedCount: 0,
    ...overrides,
  };
}

function makeCloudAiStatus(overrides: Partial<DesktopCloudAiStatus> = {}): DesktopCloudAiStatus {
  return {
    connected: true,
    serverUrl: 'http://154.8.155.71:27865',
    username: 'alice',
    role: 'user',
    aiAccess: true,
    aiInviteConfigured: true,
    allowAiFullAccess: false,
    elevated: false,
    status: {
      hasAgy: true,
      agyPath: '/usr/local/bin/agy',
      allowAiFullAccess: false,
      defaultModel: 'gemini-4-neon-xhigh',
    },
    ...overrides,
  };
}

describe('Desktop Local / Cloud agy source switcher', () => {
  beforeEach(() => {
    installMemoryStorage();
    // Simulate Wails desktop runtime
    vi.stubGlobal('window', {
      runtime: { EventsOn: () => () => {} },
      go: { main: { DesktopApp: { GetLocalConfig: async () => ({ baseUrl: 'http://127.0.0.1:1', token: 't' }) } } },
    });
    useStudioStore.setState({
      booted: true,
      auth: { authEnabled: false, authenticated: true, allowAiFullAccess: true, elevated: false, elevatedUntil: '' },
      system: makeSystem(true),
      filePath: 'song.tymp',
      content: 'Song\ninstruments:PNO\n',
      savedContent: 'Song\ninstruments:PNO\n',
      savedSha: 'abc123',
      dirty: false,
      meta: { version: 1, conversationId: 'local-conv-1', cloudConversationId: 'cloud-conv-9' },
      aiSource: 'local',
      aiSourceExplicit: false,
      desktopCloudStatus: null,
      cloudAiStatus: null,
      cloudAiLoading: false,
      permissionMode: 'patch-review',
      aiModel: '',
      aiModels: [],
      aiDefaultModel: '',
      aiLastUsedModel: '',
      aiModelsLoading: false,
      aiModelsError: '',
      sv2AutoPush: false,
      activeTurnId: null,
      activeTurnSource: null,
      messages: [],
      proposals: [],
      turns: [],
      toast: null,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('allows local desktop agy with ZERO cloud login or invite when local agy is detected', async () => {
    const localChatSpy = vi.spyOn(api, 'aiChat').mockResolvedValue({ turnId: 'turn-local-1' });
    const cloudChatSpy = vi.spyOn(desktopCloud, 'aiChat').mockResolvedValue({ turnId: 'turn-cloud-1' });

    await useStudioStore.getState().sendAiPrompt('配和声');

    expect(localChatSpy).toHaveBeenCalledTimes(1);
    expect(localChatSpy.mock.calls[0][0].conversationId).toBe('local-conv-1');
    expect(cloudChatSpy).not.toHaveBeenCalled();
    expect(useStudioStore.getState().activeTurnSource).toBe('local');
  });

  it('blocks local desktop send when local agy is NOT detected', async () => {
    useStudioStore.setState({ system: makeSystem(false), aiSource: 'local', aiSourceExplicit: true });
    const localChatSpy = vi.spyOn(api, 'aiChat').mockResolvedValue({ turnId: 'turn-local-1' });

    await useStudioStore.getState().sendAiPrompt('配和声');

    expect(localChatSpy).not.toHaveBeenCalled();
    expect(useStudioStore.getState().toast?.text).toContain('未检测到本机 agy');
  });

  it('auto-switches to cloud agy when local agy is missing, no explicit pref, and cloud has AI access', async () => {
    useStudioStore.setState({ system: makeSystem(false), aiSource: 'local', aiSourceExplicit: false });
    const statusSpy = vi.spyOn(desktopCloud, 'aiStatus').mockResolvedValue(makeCloudAiStatus());
    const streamSpy = vi.spyOn(desktopCloud, 'aiStream').mockResolvedValue({ ok: true, active: true });
    vi.spyOn(desktopCloud, 'aiModels').mockResolvedValue({
      models: [{ id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' }],
      defaultModel: 'gemini-4-neon-xhigh',
      lastUsedModel: '',
    });

    useStudioStore.getState().setDesktopCloudStatus(makeCloudStatus());
    await vi.waitFor(() => {
      expect(useStudioStore.getState().aiSource).toBe('cloud');
      expect(streamSpy).toHaveBeenCalledWith(true);
    });

    expect(useStudioStore.getState().aiSourceExplicit).toBe(false);
    expect(statusSpy).toHaveBeenCalled();
  });

  it('respects explicit local preference and does NOT auto-switch to cloud', async () => {
    useStudioStore.setState({ system: makeSystem(false), aiSource: 'local', aiSourceExplicit: true });
    const statusSpy = vi.spyOn(desktopCloud, 'aiStatus').mockResolvedValue(makeCloudAiStatus());

    useStudioStore.getState().setDesktopCloudStatus(makeCloudStatus());
    await new Promise((r) => setTimeout(r, 10));

    expect(useStudioStore.getState().aiSource).toBe('local');
    expect(statusSpy).not.toHaveBeenCalled();
  });

  it('routes cloud chat with isolated cloudConversationId, disables sv2AutoPush, and routes proposals by origin source', async () => {
    vi.spyOn(desktopCloud, 'aiStatus').mockResolvedValue(makeCloudAiStatus());
    vi.spyOn(desktopCloud, 'aiStream').mockResolvedValue({ ok: true, active: true });
    vi.spyOn(desktopCloud, 'aiModels').mockResolvedValue({
      models: [{ id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' }],
      defaultModel: 'gemini-4-neon-xhigh',
      lastUsedModel: '',
    });
    const cloudChatSpy = vi.spyOn(desktopCloud, 'aiChat').mockResolvedValue({ turnId: 'turn-cloud-7' });
    const cloudAcceptSpy = vi.spyOn(desktopCloud, 'aiAcceptProposal').mockResolvedValue({
      id: 'prop-c1',
      turnId: 'turn-cloud-7',
      source: 'cloud',
      filePath: 'song.tymp',
      explanation: 'cloud edit',
      originalText: 'Song\ninstruments:PNO\n',
      proposedText: 'Song Patched\ninstruments:PNO\n',
      afterSha256: 'newsha',
      status: 'accepted',
      createdAt: new Date().toISOString(),
    });
    const localAcceptSpy = vi.spyOn(api, 'aiAcceptProposal');

    useStudioStore.setState({
      desktopCloudStatus: makeCloudStatus(),
      permissionMode: 'host-unrestricted',
      sv2AutoPush: true,
    });
    await useStudioStore.getState().setAiSource('cloud', { explicit: true });

    // Switching regular cloud user to cloud mode downgrades host-unrestricted -> patch-review and clears sv2AutoPush
    expect(useStudioStore.getState().permissionMode).toBe('patch-review');
    expect(useStudioStore.getState().sv2AutoPush).toBe(false);

    await useStudioStore.getState().sendAiPrompt('云端润色');
    expect(cloudChatSpy).toHaveBeenCalledTimes(1);
    expect(cloudChatSpy.mock.calls[0][0].conversationId).toBe('cloud-conv-9');
    expect(cloudChatSpy.mock.calls[0][0].sv2AutoPush).toBe(false);

    // Receive cloud proposal + done event with new cloud conversationId
    useStudioStore.getState().handleAiEvent({
      type: 'proposal',
      source: 'cloud',
      turnId: 'turn-cloud-7',
      conversationId: 'cloud-conv-new',
      proposal: {
        id: 'prop-c1',
        turnId: 'turn-cloud-7',
        filePath: 'song.tymp',
        explanation: 'cloud edit',
        originalText: 'Song\ninstruments:PNO\n',
        proposedText: 'Song Patched\ninstruments:PNO\n',
        status: 'pending',
        createdAt: new Date().toISOString(),
      },
      timestamp: new Date().toISOString(),
    });
    useStudioStore.getState().handleAiEvent({
      type: 'done',
      source: 'cloud',
      turnId: 'turn-cloud-7',
      model: 'gemini-4-neon-xhigh',
      timestamp: new Date().toISOString(),
    });

    // Local conversationId untouched, cloudConversationId updated!
    expect(useStudioStore.getState().meta.conversationId).toBe('local-conv-1');
    expect(useStudioStore.getState().meta.cloudConversationId).toBe('cloud-conv-new');

    // Switch back to local BEFORE accepting the cloud proposal -> acceptProposal MUST still hit desktopCloud!
    await useStudioStore.getState().setAiSource('local', { explicit: true });
    await useStudioStore.getState().acceptProposal('prop-c1');

    expect(cloudAcceptSpy).toHaveBeenCalledWith('prop-c1', {
      expectedLocalSha256: 'abc123',
      filePath: 'song.tymp',
    });
    expect(localAcceptSpy).not.toHaveBeenCalled();
    expect(useStudioStore.getState().content).toBe('Song Patched\ninstruments:PNO\n');
    expect(useStudioStore.getState().savedSha).toBe('newsha');
  });
});
