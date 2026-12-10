import type {
  AiArtifactInfo,
  AiSessionRecord,
  AiSource,
  ProjectMeta,
  StoredChatMessage,
} from '../api/types';

export const MAX_AI_SESSIONS = 30;
export const MAX_AI_MSGS_PER_SESSION = 120;
export const DEFAULT_SESSION_TITLE = '新对话';

const MAX_THOUGHTS = 20;
const MAX_THOUGHT_CHARS = 2000;
const MAX_TEXT_CHARS = 32000;

export function generateSessionId(): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `sess_${Date.now().toString(36)}_${rand}`;
}

export function deriveSessionTitle(prompt: string): string {
  const compact = prompt.replace(/\s+/g, ' ').trim();
  if (!compact) return DEFAULT_SESSION_TITLE;
  const chars = Array.from(compact);
  if (chars.length <= 28) return compact;
  return chars.slice(0, 28).join('') + '…';
}

export function createEmptySession(
  source: AiSource,
  nowIso = new Date().toISOString()
): AiSessionRecord {
  return {
    id: generateSessionId(),
    title: DEFAULT_SESSION_TITLE,
    source,
    createdAt: nowIso,
    updatedAt: nowIso,
    messages: [],
  };
}

function truncateStr(s: string, maxChars: number): string {
  if (!s || s.length <= maxChars) return s;
  const chars = Array.from(s);
  if (chars.length <= maxChars) return s;
  return chars.slice(0, maxChars).join('');
}

export function sanitizeMessageForPersist(m: StoredChatMessage): StoredChatMessage {
  const thoughts = (m.thoughts ?? [])
    .slice(-MAX_THOUGHTS)
    .map((t) => truncateStr(t, MAX_THOUGHT_CHARS));
  const out: StoredChatMessage = {
    id: m.id,
    role: m.role,
    text: truncateStr(m.text ?? '', MAX_TEXT_CHARS),
    thoughts,
    tools: [...(m.tools ?? [])],
    timestamp: m.timestamp || new Date().toISOString(),
  };
  if (m.turnId) out.turnId = m.turnId;
  if (m.aiSource) out.aiSource = m.aiSource;
  if (m.permission) out.permission = m.permission;
  if (m.requestedModel) out.requestedModel = m.requestedModel;
  if (m.model) out.model = m.model;
  if (m.toolErrors?.length) out.toolErrors = m.toolErrors.map((e) => ({ ...e }));
  if (m.artifacts?.length) out.artifacts = m.artifacts.map((a) => ({ ...a }));
  if (m.error) out.error = truncateStr(m.error, 4000);
  // Never persist pending: true to disk — reloaded sessions must never look stuck in-flight.
  return out;
}

export function hydrateStoredMessage(m: StoredChatMessage): StoredChatMessage {
  const wasPending = Boolean(m.pending);
  const text = m.text ?? '';
  const error =
    m.error || (wasPending && !text && m.role === 'ai' ? '会话在执行完成前已中断' : undefined);
  return {
    id: m.id || `m-${Math.random().toString(36).slice(2, 8)}`,
    role: m.role === 'user' ? 'user' : 'ai',
    turnId: m.turnId,
    aiSource: m.aiSource,
    permission: m.permission,
    requestedModel: m.requestedModel,
    model: m.model,
    text,
    thoughts: Array.isArray(m.thoughts) ? [...m.thoughts] : [],
    tools: Array.isArray(m.tools) ? [...m.tools] : [],
    toolErrors: Array.isArray(m.toolErrors) ? m.toolErrors.map((e) => ({ ...e })) : undefined,
    artifacts: Array.isArray(m.artifacts) ? m.artifacts.map((a) => ({ ...a })) : undefined,
    error,
    pending: false,
    timestamp: m.timestamp || new Date().toISOString(),
  };
}

export function collectSessionArtifacts(session: AiSessionRecord | null | undefined): AiArtifactInfo[] {
  if (!session || !session.messages?.length) return [];
  const seen = new Set<string>();
  const out: AiArtifactInfo[] = [];
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const arts = session.messages[i].artifacts;
    if (!arts?.length) continue;
    for (let j = arts.length - 1; j >= 0; j--) {
      const a = arts[j];
      if (!a?.id || seen.has(a.id)) continue;
      seen.add(a.id);
      out.push(a);
    }
  }
  return out;
}

export interface HydratedAiSessions {
  sessions: AiSessionRecord[];
  activeLocalId: string | null;
  activeCloudId: string | null;
  activeSession: AiSessionRecord;
  artifacts: AiArtifactInfo[];
}

/**
 * Hydrates per-score AI session history from `.tympproj.json`, automatically migrating
 * legacy `conversationId` / `cloudConversationId` entries and ensuring an active session
 * exists for `activeSource`.
 */
export function hydrateSessionsFromMeta(
  meta: ProjectMeta | null | undefined,
  activeSource: AiSource,
  nowIso = new Date().toISOString()
): HydratedAiSessions {
  const m = meta ?? { version: 1 };
  const seen = new Set<string>();
  const sessions: AiSessionRecord[] = [];

  if (Array.isArray(m.aiSessions)) {
    for (const raw of m.aiSessions) {
      if (!raw || !raw.id || seen.has(raw.id)) continue;
      seen.add(raw.id);
      const src: AiSource = raw.source === 'cloud' ? 'cloud' : 'local';
      const msgs = Array.isArray(raw.messages) ? raw.messages.map(hydrateStoredMessage) : [];
      sessions.push({
        id: raw.id,
        title: (raw.title || '').trim() || DEFAULT_SESSION_TITLE,
        source: src,
        conversationId: raw.conversationId || undefined,
        createdAt: raw.createdAt || nowIso,
        updatedAt: raw.updatedAt || raw.createdAt || nowIso,
        lastModel: raw.lastModel || undefined,
        messages: msgs,
      });
    }
  }

  // Legacy migration: preserve pre-v1.3.1 conversationId / cloudConversationId handles
  if (sessions.length === 0) {
    if (m.conversationId) {
      sessions.push({
        id: generateSessionId(),
        title: '历史会话 (已迁移)',
        source: 'local',
        conversationId: m.conversationId,
        createdAt: nowIso,
        updatedAt: nowIso,
        messages: [],
      });
    }
    if (m.cloudConversationId) {
      sessions.push({
        id: generateSessionId(),
        title: '历史云端会话 (已迁移)',
        source: 'cloud',
        conversationId: m.cloudConversationId,
        createdAt: nowIso,
        updatedAt: nowIso,
        messages: [],
      });
    }
  }

  sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const pickForSource = (src: AiSource, preferredId?: string): string | null => {
    if (preferredId && sessions.some((s) => s.id === preferredId && s.source === src)) {
      return preferredId;
    }
    const found = sessions.find((s) => s.source === src);
    return found ? found.id : null;
  };

  let activeLocalId = pickForSource('local', m.activeAiSessionId);
  let activeCloudId = pickForSource('cloud', m.activeCloudAiSessionId);

  let activeId = activeSource === 'cloud' ? activeCloudId : activeLocalId;
  if (!activeId) {
    const fresh = createEmptySession(activeSource, nowIso);
    sessions.unshift(fresh);
    activeId = fresh.id;
    if (activeSource === 'cloud') activeCloudId = fresh.id;
    else activeLocalId = fresh.id;
  }

  const activeSession = sessions.find((s) => s.id === activeId)!;
  return {
    sessions,
    activeLocalId,
    activeCloudId,
    activeSession,
    artifacts: collectSessionArtifacts(activeSession),
  };
}

/**
 * Produces an updated `ProjectMeta` with sanitized/pruned AI sessions (never dropping active
 * sessions and keeping legacy `conversationId` / `cloudConversationId` synced).
 */
export function applySessionsToMeta(
  meta: ProjectMeta,
  sessions: AiSessionRecord[],
  activeLocalId: string | null,
  activeCloudId: string | null
): ProjectMeta {
  // Prune empty untouched non-active sessions so switching/opening doesn't accumulate empty shells
  const kept = sessions.filter(
    (s) =>
      s.id === activeLocalId ||
      s.id === activeCloudId ||
      s.messages.length > 0 ||
      Boolean(s.conversationId)
  );

  // Sort active first when trimming > MAX_AI_SESSIONS, then by updatedAt descending
  let trimmed = [...kept];
  if (trimmed.length > MAX_AI_SESSIONS) {
    trimmed.sort((a, b) => {
      const aAct = a.id === activeLocalId || a.id === activeCloudId ? 1 : 0;
      const bAct = b.id === activeLocalId || b.id === activeCloudId ? 1 : 0;
      if (aAct !== bAct) return bAct - aAct;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    trimmed = trimmed.slice(0, MAX_AI_SESSIONS);
  }
  trimmed.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const persisted: AiSessionRecord[] = trimmed.map((s) => ({
    id: s.id,
    title: truncateStr((s.title || DEFAULT_SESSION_TITLE).trim() || DEFAULT_SESSION_TITLE, 120),
    source: s.source === 'cloud' ? 'cloud' : 'local',
    ...(s.conversationId ? { conversationId: s.conversationId } : {}),
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    ...(s.lastModel ? { lastModel: s.lastModel } : {}),
    messages: s.messages.slice(-MAX_AI_MSGS_PER_SESSION).map(sanitizeMessageForPersist),
  }));

  // Do not persist a lone empty shell with zero messages & zero conversationId if no history exists
  const hasAnyContent = persisted.some((s) => s.messages.length > 0 || Boolean(s.conversationId));
  const localActive = persisted.find((s) => s.id === activeLocalId && s.source === 'local');
  const cloudActive = persisted.find((s) => s.id === activeCloudId && s.source === 'cloud');

  const next: ProjectMeta = {
    ...meta,
    conversationId: localActive?.conversationId || undefined,
    cloudConversationId: cloudActive?.conversationId || undefined,
    aiSessions: hasAnyContent ? persisted : undefined,
    activeAiSessionId: hasAnyContent && activeLocalId ? activeLocalId : undefined,
    activeCloudAiSessionId: hasAnyContent && activeCloudId ? activeCloudId : undefined,
  };
  return next;
}

export function updateSessionById(
  sessions: AiSessionRecord[],
  sessionId: string,
  updater: (prev: AiSessionRecord) => AiSessionRecord
): AiSessionRecord[] {
  const next = sessions.map((s) => (s.id === sessionId ? updater(s) : s));
  next.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return next;
}

export function clearSessionById(
  sessions: AiSessionRecord[],
  sessionId: string,
  nowIso = new Date().toISOString()
): AiSessionRecord[] {
  return updateSessionById(sessions, sessionId, (s) => ({
    ...s,
    title: DEFAULT_SESSION_TITLE,
    conversationId: undefined,
    lastModel: undefined,
    updatedAt: nowIso,
    messages: [],
  }));
}

export function renameSessionById(
  sessions: AiSessionRecord[],
  sessionId: string,
  title: string
): AiSessionRecord[] {
  const clean = truncateStr(title.replace(/\s+/g, ' ').trim(), 80);
  if (!clean) return sessions;
  return sessions.map((s) => (s.id === sessionId ? { ...s, title: clean } : s));
}

export function deleteSessionById(
  sessions: AiSessionRecord[],
  sessionId: string,
  activeSource: AiSource,
  activeLocalId: string | null,
  activeCloudId: string | null,
  nowIso = new Date().toISOString()
): {
  sessions: AiSessionRecord[];
  activeLocalId: string | null;
  activeCloudId: string | null;
  activeSession: AiSessionRecord;
} {
  const remaining = sessions.filter((s) => s.id !== sessionId);
  let nextLocal = activeLocalId === sessionId ? null : activeLocalId;
  let nextCloud = activeCloudId === sessionId ? null : activeCloudId;

  if (!nextLocal) {
    const cand = remaining.find((s) => s.source === 'local');
    if (cand) nextLocal = cand.id;
  }
  if (!nextCloud) {
    const cand = remaining.find((s) => s.source === 'cloud');
    if (cand) nextCloud = cand.id;
  }

  let curId = activeSource === 'cloud' ? nextCloud : nextLocal;
  if (!curId) {
    const fresh = createEmptySession(activeSource, nowIso);
    remaining.unshift(fresh);
    curId = fresh.id;
    if (activeSource === 'cloud') nextCloud = fresh.id;
    else nextLocal = fresh.id;
  }

  const activeSession = remaining.find((s) => s.id === curId)!;
  return {
    sessions: remaining,
    activeLocalId: nextLocal,
    activeCloudId: nextCloud,
    activeSession,
  };
}

export function clearAllSessionsForScope(
  sessions: AiSessionRecord[],
  scope: AiSource | 'all',
  activeSource: AiSource,
  activeLocalId: string | null,
  activeCloudId: string | null,
  nowIso = new Date().toISOString()
): {
  sessions: AiSessionRecord[];
  activeLocalId: string | null;
  activeCloudId: string | null;
  activeSession: AiSessionRecord;
} {
  const remaining = scope === 'all' ? [] : sessions.filter((s) => s.source !== scope);
  let nextLocal = scope === 'all' || scope === 'local' ? null : activeLocalId;
  let nextCloud = scope === 'all' || scope === 'cloud' ? null : activeCloudId;

  let curId = activeSource === 'cloud' ? nextCloud : nextLocal;
  if (!curId || !remaining.some((s) => s.id === curId)) {
    const fresh = createEmptySession(activeSource, nowIso);
    remaining.unshift(fresh);
    curId = fresh.id;
    if (activeSource === 'cloud') nextCloud = fresh.id;
    else nextLocal = fresh.id;
  }
  const activeSession = remaining.find((s) => s.id === curId)!;
  return {
    sessions: remaining,
    activeLocalId: nextLocal,
    activeCloudId: nextCloud,
    activeSession,
  };
}

export function formatSessionAsMarkdown(session: AiSessionRecord, filePath: string): string {
  const lines: string[] = [];
  lines.push(`# ${session.title || DEFAULT_SESSION_TITLE}`);
  lines.push('');
  lines.push(`- **乐谱文件**: \`${filePath || '未命名'}\``);
  lines.push(`- **AI 来源**: ${session.source === 'cloud' ? '云端 agy' : '本机 / 服务端 agy'}`);
  if (session.lastModel) lines.push(`- **实际模型**: \`${session.lastModel}\``);
  if (session.conversationId) lines.push(`- **Conversation ID**: \`${session.conversationId}\``);
  lines.push(`- **更新时间**: ${session.updatedAt}`);
  lines.push('');
  lines.push('---');
  lines.push('');
  for (const m of session.messages) {
    if (m.role === 'user') {
      lines.push(`## 用户 (${m.timestamp})`);
      lines.push('');
      lines.push(m.text);
      lines.push('');
    } else {
      const modelTag = m.model ? ` · \`${m.model}\`` : '';
      lines.push(`## Antigravity AI${modelTag} (${m.timestamp})`);
      lines.push('');
      if (m.tools.length > 0) {
        lines.push(`> 调用工具: ${m.tools.map((t) => `\`${t}\``).join(', ')}`);
        lines.push('');
      }
      if (m.text) {
        lines.push(m.text);
        lines.push('');
      }
      if (m.artifacts?.length) {
        lines.push(`> 关联方案文件: ${m.artifacts.map((a) => `\`${a.name}\``).join(', ')}`);
        lines.push('');
      }
      if (m.error) {
        lines.push(`> 错误: ${m.error}`);
        lines.push('');
      }
    }
  }
  return lines.join('\n').trim() + '\n';
}

export function formatRelativeSessionTime(iso: string, nowMs = Date.now()): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - t) / 1000));
  if (diffSec < 45) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const d = new Date(t);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}
