import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, desktopCloud } from '../../api/client';
import type { AiArtifactInfo, AstResponse } from '../../api/types';
import { audioEngine } from '../../audio/AudioEngine';
import { MarkdownView } from '../MarkdownView';
import { useStudioStore } from '../../store/studioStore';

function makeMinimalAst(): AstResponse {
  return {
    version: 1,
    headWidth: 10,
    parseMs: 0.1,
    works: [{ index: 0, title: 'Demo', author: 'A', maxCol: 64, maxMeasure: 4 }],
    groups: [{ index: 0, work: 0, headLine: 4, tailLine: 6, accompSplitLine: 0 }],
    timeSegs: [
      { work: 0, group: 0, startCol: 0, measureBase: 0, mcols: 16, beats: 4, beatType: 4, accu: 4, fifths: 0, isMinor: false, tempo: 120 },
    ],
    rows: [],
    voices: [
      {
        index: 0,
        workIdx: 0,
        groupIdx: 0,
        line: 5,
        id: 'MEL',
        protoId: 'VOC',
        nameEn: 'Lead',
        nameZh: '主唱',
        program: 1,
        clef: 'G',
        kind: 0,
        unpitched: 0,
        transpose: 0,
        octaveBase: 4,
        isMelody: true,
        isHarmony: false,
        isAccomp: false,
        isEmpty: false,
        auxAboveLines: [],
        auxBelowLines: [],
        lyricLines: [],
        notes: [],
      },
    ],
    chords: [],
    marks: [],
    directions: [],
    diagnostics: [],
  };
}

describe('MarkdownView XSS safety & allowlisted artifact links', () => {
  it('renders allowlisted plan file:/// links as interactive buttons and neutralizes unsafe schemes', () => {
    const planArt: AiArtifactInfo = {
      id: 'art_plan_1',
      turnId: 'turn_1',
      conversationId: 'conv_1',
      name: 'implementation_plan.md',
      title: '钢琴伴奏编曲方案',
      kind: 'plan',
      sizeBytes: 1280,
      updatedAt: '2026-12-10T12:00:00Z',
    };
    const md = [
      '# 编曲计划',
      '',
      '详见 [implementation_plan.md](file:///C:/Users/fanmm/.gemini/antigravity-cli/brain/conv_1/implementation_plan.md) 与 [外链](https://example.com/guide)。',
      '',
      '危险链接测试：[xss](javascript:alert(1)) 与 [越权文件](file:///C:/Windows/win.ini) 与 <script>alert(1)</script>',
    ].join('\n');

    const html = renderToStaticMarkup(
      React.createElement(MarkdownView, {
        text: md,
        artifacts: [planArt],
        onOpenArtifact: () => {},
      })
    );

    // Allowlisted plan link becomes a button (never a raw file:// anchor!)
    expect(html).toContain('data-testid="md-artifact-link"');
    expect(html).toContain('implementation_plan.md');
    expect(html).not.toContain('href="file://');
    // Safe https link stays an external anchor with noopener
    expect(html).toContain('href="https://example.com/guide"');
    expect(html).toContain('rel="noopener noreferrer"');
    // Dangerous javascript: link and raw <script> are completely neutralized
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });
});

describe('Plan artifact viewer & executeAiPlan store actions', () => {
  const origWindow = globalThis.window;

  beforeEach(() => {
    useStudioStore.setState({
      filePath: 'song.tymp',
      content: 'Demo by A\n{ |4/4 |=C |vb120 }||\nLV||1 2 3 4\n}||\n',
      ast: makeMinimalAst(),
      meta: { version: 1, conversationId: 'conv_local_1', cloudConversationId: 'conv_cloud_1' },
      system: {
        version: '1.1',
        mode: 'desktop',
        workspaceRoot: '/ws',
        authEnabled: false,
        allowAiFullAccess: true,
        capabilities: { museScore4Path: '', hasMuseScore4: false, browserPath: '', hasJianpuPdf: false, hasSvpC: true },
        soundFont: { name: '', path: '', size: 0, found: false },
        ai: { hasAgy: true, agyPath: '/bin/agy', allowAiFullAccess: true },
        sv2BridgeDir: '',
      },
      aiSource: 'local',
      permissionMode: 'plan',
      activeTurnId: null,
      activeTurnSource: null,
      messages: [],
      proposals: [],
      turns: [],
      aiArtifacts: [],
      activeArtifact: null,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (origWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      globalThis.window = origWindow;
    }
  });

  it('captures artifact & tool_result errors via handleAiEvent, opens artifact, and executes plan in patch-review', async () => {
    const art: AiArtifactInfo = {
      id: 'art_42',
      turnId: 'turn_100',
      conversationId: 'conv_local_1',
      name: 'implementation_plan.md',
      title: '弦乐配器方案',
      kind: 'plan',
      sizeBytes: 2048,
      updatedAt: '2026-12-10T12:00:00Z',
    };

    const st = useStudioStore.getState();
    st.handleAiEvent({
      type: 'tool_result',
      turnId: 'turn_100',
      toolName: 'tymp_get_score_summary',
      error: 'permission denied',
      timestamp: '2026-12-10T12:00:00Z',
    });
    st.handleAiEvent({
      type: 'artifact',
      turnId: 'turn_100',
      conversationId: 'conv_local_1',
      artifact: art,
      timestamp: '2026-12-10T12:00:01Z',
    });

    const afterEv = useStudioStore.getState();
    expect(afterEv.aiArtifacts).toHaveLength(1);
    expect(afterEv.messages[0].toolErrors).toEqual([
      { toolName: 'tymp_get_score_summary', error: 'permission denied' },
    ]);
    expect(afterEv.messages[0].artifacts?.[0].id).toBe('art_42');

    // Local fetch
    const localSpy = vi.spyOn(api, 'aiGetArtifact').mockResolvedValue({
      ...art,
      content: '# 弦乐配器方案\n\n第 1 小节起进大提琴长音。',
    });
    await useStudioStore.getState().openAiArtifact(art);
    expect(localSpy).toHaveBeenCalledWith('art_42');
    expect(useStudioStore.getState().activeArtifact?.content).toContain('大提琴长音');

    // Desktop cloud fetch routes to desktopCloud.aiGetArtifact
    globalThis.window = {
      go: { main: { DesktopApp: {} } },
      runtime: { EventsOn: vi.fn(() => () => {}) },
    } as unknown as Window & typeof globalThis;
    const cloudSpy = vi.spyOn(desktopCloud, 'aiGetArtifact').mockResolvedValue({
      ...art,
      id: 'art_cloud_9',
      source: 'cloud',
      content: '# 云端方案',
    });
    await useStudioStore.getState().openAiArtifact({ ...art, id: 'art_cloud_9', source: 'cloud' });
    expect(cloudSpy).toHaveBeenCalledWith('art_cloud_9');
    expect(useStudioStore.getState().activeArtifact?.content).toBe('# 云端方案');

    // executeAiPlan switches permissionMode -> patch-review, closes modal, and sends chat in same conversation
    const chatSpy = vi.spyOn(api, 'aiChat').mockResolvedValue({ turnId: 'turn_exec_1' });
    await useStudioStore.getState().executeAiPlan(art);
    expect(useStudioStore.getState().permissionMode).toBe('patch-review');
    expect(useStudioStore.getState().activeArtifact).toBeNull();
    expect(chatSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        permission: 'patch-review',
        conversationId: 'conv_local_1',
      })
    );
  });
});

describe('moveCursorOnStop transport behavior (default ON + sync caret.col)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('defaults to ON and syncs both playCol and caret.col on togglePlay stop and two-stage stopPlay', () => {
    useStudioStore.setState({
      ast: makeMinimalAst(),
      playing: true,
      playCol: 8,
      playSec: 1.0,
      caret: { line: 5, col: 2 },
      moveCursorOnStop: true,
    });
    const stopSpy = vi.spyOn(audioEngine, 'stop').mockReturnValue({ col: 28.7, sec: 3.58 });

    // 1. togglePlay while playing -> stops at col 28 and moves BOTH playCol and caret.col!
    useStudioStore.getState().togglePlay();
    expect(stopSpy).toHaveBeenCalledWith(true, true);
    expect(useStudioStore.getState().playing).toBe(false);
    expect(useStudioStore.getState().playCol).toBe(28);
    expect(useStudioStore.getState().caret).toEqual({ line: 5, col: 28 });

    // 2. stopPlay while playing -> moves both playCol and caret.col to stopped position (36)
    stopSpy.mockReturnValue({ col: 36.2, sec: 4.52 });
    useStudioStore.setState({ playing: true, playCol: 28, caret: { line: 5, col: 28 } });
    useStudioStore.getState().stopPlay();
    expect(stopSpy).toHaveBeenLastCalledWith(true, true);
    expect(useStudioStore.getState().playCol).toBe(36);
    expect(useStudioStore.getState().caret.col).toBe(36);

    // 3. Second stopPlay while already stopped -> rewinds playCol to 0
    useStudioStore.getState().stopPlay();
    expect(stopSpy).toHaveBeenLastCalledWith(false, false);
    expect(useStudioStore.getState().playCol).toBe(0);
    expect(useStudioStore.getState().playSec).toBe(0);

    // 4. When moveCursorOnStop is OFF -> togglePlay stop does NOT move caret.col
    stopSpy.mockReturnValue({ col: 4, sec: 0.5 });
    useStudioStore.setState({
      moveCursorOnStop: false,
      playing: true,
      playCol: 12,
      caret: { line: 5, col: 6 },
    });
    useStudioStore.getState().togglePlay();
    expect(stopSpy).toHaveBeenLastCalledWith(true, false);
    expect(useStudioStore.getState().caret.col).toBe(6);
  });
});
