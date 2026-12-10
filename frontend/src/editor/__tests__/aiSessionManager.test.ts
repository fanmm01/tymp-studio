import { describe, expect, it } from 'vitest';
import type { AiSessionRecord, ProjectMeta } from '../../api/types';
import {
  applySessionsToMeta,
  clearAllSessionsForScope,
  clearSessionById,
  collectSessionArtifacts,
  createEmptySession,
  DEFAULT_SESSION_TITLE,
  deleteSessionById,
  deriveSessionTitle,
  formatSessionAsMarkdown,
  hydrateSessionsFromMeta,
  MAX_AI_SESSIONS,
  renameSessionById,
} from '../aiSessionManager';

describe('aiSessionManager (v1.3.1 persistent AI sessions)', () => {
  it('migrates legacy conversationId and cloudConversationId into separate local/cloud sessions', () => {
    const legacyMeta: ProjectMeta = {
      version: 1,
      conversationId: 'legacy-local-1',
      cloudConversationId: 'legacy-cloud-9',
    };
    const hydLocal = hydrateSessionsFromMeta(legacyMeta, 'local', '2026-12-10T10:00:00Z');
    expect(hydLocal.sessions).toHaveLength(2);
    expect(hydLocal.activeSession.source).toBe('local');
    expect(hydLocal.activeSession.conversationId).toBe('legacy-local-1');
    expect(hydLocal.activeCloudId).toBeTruthy();

    const hydCloud = hydrateSessionsFromMeta(legacyMeta, 'cloud', '2026-12-10T10:00:00Z');
    expect(hydCloud.activeSession.source).toBe('cloud');
    expect(hydCloud.activeSession.conversationId).toBe('legacy-cloud-9');
  });

  it('recovers stale pending messages safely on reload and collects session artifacts', () => {
    const meta: ProjectMeta = {
      version: 1,
      activeAiSessionId: 's1',
      aiSessions: [
        {
          id: 's1',
          title: '钢琴伴奏编配',
          source: 'local',
          conversationId: 'c1',
          createdAt: '2026-12-10T10:00:00Z',
          updatedAt: '2026-12-10T10:05:00Z',
          messages: [
            {
              id: 'u1',
              role: 'user',
              text: '加一段炫技分解和弦',
              thoughts: [],
              tools: [],
              timestamp: '2026-12-10T10:00:00Z',
            },
            {
              id: 'a1',
              role: 'ai',
              turnId: 't1',
              permission: 'host-unrestricted',
              text: '',
              thoughts: [],
              tools: ['tymp_get_score_summary'],
              artifacts: [
                {
                  id: 'art_1',
                  name: 'plan.md',
                  title: '炫技钢琴方案',
                  kind: 'plan',
                  turnId: 't1',
                  conversationId: 'c1',
                  sizeBytes: 512,
                  updatedAt: '2026-12-10T10:04:00Z',
                },
              ],
              pending: true,
              timestamp: '2026-12-10T10:01:00Z',
            },
          ],
        },
      ],
    };

    const hyd = hydrateSessionsFromMeta(meta, 'local');
    expect(hyd.activeSession.messages[1].pending).toBe(false);
    expect(hyd.activeSession.messages[1].error).toContain('中断');
    expect(hyd.activeSession.messages[1].permission).toBe('host-unrestricted');
    expect(hyd.artifacts).toHaveLength(1);
    expect(hyd.artifacts[0].id).toBe('art_1');
    expect(collectSessionArtifacts(hyd.activeSession)).toHaveLength(1);
  });

  it('supports clearing, renaming, deleting, clearing all, pruning >30 sessions, and Markdown export', () => {
    expect(deriveSessionTitle('   请给主歌配一段   轻盈的分解和弦与低音行进\n谢谢  ')).toBe(
      '请给主歌配一段 轻盈的分解和弦与低音行进 谢谢'
    );
    expect(deriveSessionTitle('a'.repeat(40)).endsWith('…')).toBe(true);

    const s1: AiSessionRecord = {
      ...createEmptySession('local', '2026-12-10T10:00:00Z'),
      id: 's1',
      title: '副歌编配',
      conversationId: 'conv-1',
      lastModel: 'gemini-4-neon-xhigh',
      messages: [
        { id: 'u1', role: 'user', text: '配和弦', thoughts: [], tools: [], timestamp: '2026-12-10T10:00:00Z' },
      ],
    };
    const s2: AiSessionRecord = {
      ...createEmptySession('local', '2026-12-10T10:02:00Z'),
      id: 's2',
      title: '桥段转调',
      conversationId: 'conv-2',
      messages: [
        { id: 'u2', role: 'user', text: '转 7/8 拍', thoughts: [], tools: [], timestamp: '2026-12-10T10:02:00Z' },
      ],
    };

    const renamed = renameSessionById([s2, s1], 's1', '副歌高潮钢琴');
    expect(renamed.find((x) => x.id === 's1')?.title).toBe('副歌高潮钢琴');

    const md = formatSessionAsMarkdown(renamed.find((x) => x.id === 's1')!, 'demo.tymp');
    expect(md).toContain('# 副歌高潮钢琴');
    expect(md).toContain('demo.tymp');
    expect(md).toContain('配和弦');

    const cleared = clearSessionById(renamed, 's1', '2026-12-10T10:10:00Z');
    const c1 = cleared.find((x) => x.id === 's1')!;
    expect(c1.messages).toHaveLength(0);
    expect(c1.conversationId).toBeUndefined();
    expect(c1.title).toBe(DEFAULT_SESSION_TITLE);

    const afterDel = deleteSessionById(renamed, 's2', 'local', 's2', null, '2026-12-10T10:12:00Z');
    expect(afterDel.sessions.map((x) => x.id)).toEqual(['s1']);
    expect(afterDel.activeLocalId).toBe('s1');

    const afterClearAll = clearAllSessionsForScope(renamed, 'all', 'local', 's2', null, '2026-12-10T10:15:00Z');
    expect(afterClearAll.sessions).toHaveLength(1);
    expect(afterClearAll.activeSession.messages).toHaveLength(0);

    // Pruning caps at MAX_AI_SESSIONS while keeping active session
    const many: AiSessionRecord[] = [];
    for (let i = 0; i < MAX_AI_SESSIONS + 6; i++) {
      many.push({
        id: `sess_${i}`,
        title: `S${i}`,
        source: 'local',
        conversationId: `c${i}`,
        createdAt: `2026-12-10T10:${String(i).padStart(2, '0')}:00Z`,
        updatedAt: `2026-12-10T10:${String(i).padStart(2, '0')}:00Z`,
        messages: [{ id: `m${i}`, role: 'user', text: 'hi', thoughts: [], tools: [], timestamp: '2026-12-10T10:00:00Z' }],
      });
    }
    const meta = applySessionsToMeta({ version: 1 }, many, 'sess_0', null);
    expect(meta.aiSessions).toHaveLength(MAX_AI_SESSIONS);
    expect(meta.aiSessions?.some((x) => x.id === 'sess_0')).toBe(true);
    expect(meta.conversationId).toBe('c0');
  });
});
