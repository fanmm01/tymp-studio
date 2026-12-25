import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Cloud,
  Copy,
  Eraser,
  FileText,
  History,
  KeyRound,
  Laptop,
  Lock,
  OctagonX,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { desktopCloud, engineController, isWailsDesktop } from '../api/client';
import type { AiSource, PermissionMode } from '../api/types';
import {
  DEFAULT_SESSION_TITLE,
  MAX_AI_SESSIONS,
  formatRelativeSessionTime,
  formatSessionAsMarkdown,
} from '../editor/aiSessionManager';
import { extractDiffHunks } from '../editor/hunkDiff';
import { loadByokLocalConfig } from '../ai/directLlmClient';
import { selectionSummary } from '../editor/selectionModel';
import { modelHasEffortSuffix, useStudioStore } from '../store/studioStore';
import { MarkdownView } from './MarkdownView';

const QUICK_CHIPS = [
  { label: '配三度和声', prompt: '请为主唱声部设计一条自然贴合当前和弦进行的下方三度/六度和声声部，保持每小节总时值严格守恒。' },
  { label: '生成伴奏织体', prompt: '请使用和弦相对标记 &r"..." 为当前乐谱的钢琴/吉他伴奏声部补全流畅的伴奏织体。' },
  { label: '检查歌词/音域', prompt: '请审校当前乐谱的声部音域、标记引用、和弦外音与歌词槽位对齐，并列出改进建议。' },
  { label: '润色副歌张力', prompt: '请在副歌段落增强力度标记（|s5~|s7 / |si+）和低音推动感，不改变主旋律核心音高。' },
];

const PERM_META: Record<PermissionMode, { label: string; tag: string; badgeClass: string; desc: string }> = {
  plan: {
    label: '① 只读分析 (Plan)',
    tag: 'READ-ONLY',
    badgeClass: 'badge-info',
    desc: '--mode plan --sandbox · 仅分析建议，禁止任何写操作',
  },
  'patch-review': {
    label: '② 审批确认 (Patch Review)',
    tag: 'REVIEW',
    badgeClass: 'badge-accent',
    desc: '--mode accept-edits --sandbox · 写入暂存区，Diff + A/B 试听后人工接受',
  },
  'workspace-auto': {
    label: '③ 工作区自动 (Auto-WS)',
    tag: 'AUTO-WS',
    badgeClass: 'badge-warn',
    desc: '--mode auto --sandbox · 轮前快照 + AI 直写工作区 + 热重载可一键回滚',
  },
  'host-unrestricted': {
    label: '④ 全权限无限制 (Full-Access)',
    tag: 'FULL-ACCESS',
    badgeClass: 'badge-danger',
    desc: '--mode auto --dangerously-skip-permissions · 无沙箱直通宿主机（含审计/快照/急停）',
  },
};

export const AiDrawer: React.FC<{ width?: number }> = ({ width }) => {
  const rightTab = useStudioStore((s) => s.rightTab);
  const setRightTab = useStudioStore((s) => s.setRightTab);
  const byokEnabled = useStudioStore((s) => s.byokEnabled);
  const byokRevision = useStudioStore((s) => s.byokRevision);
  const system = useStudioStore((s) => s.system);
  const auth = useStudioStore((s) => s.auth);
  const aiSource = useStudioStore((s) => s.aiSource);
  const setAiSource = useStudioStore((s) => s.setAiSource);
  const desktopCloudStatus = useStudioStore((s) => s.desktopCloudStatus);
  const cloudAiStatus = useStudioStore((s) => s.cloudAiStatus);
  const cloudAiLoading = useStudioStore((s) => s.cloudAiLoading);
  const refreshCloudAiStatus = useStudioStore((s) => s.refreshCloudAiStatus);
  const redeemDesktopCloudInvite = useStudioStore((s) => s.redeemDesktopCloudInvite);
  const permissionMode = useStudioStore((s) => s.permissionMode);
  const setPermissionMode = useStudioStore((s) => s.setPermissionMode);
  const aiModel = useStudioStore((s) => s.aiModel);
  const setAiModel = useStudioStore((s) => s.setAiModel);
  const aiModels = useStudioStore((s) => s.aiModels);
  const aiDefaultModel = useStudioStore((s) => s.aiDefaultModel);
  const aiLastUsedModel = useStudioStore((s) => s.aiLastUsedModel);
  const aiModelsLoading = useStudioStore((s) => s.aiModelsLoading);
  const aiModelsError = useStudioStore((s) => s.aiModelsError);
  const loadAiModels = useStudioStore((s) => s.loadAiModels);
  const aiEffort = useStudioStore((s) => s.aiEffort);
  const setAiEffort = useStudioStore((s) => s.setAiEffort);
  const sv2AutoPush = useStudioStore((s) => s.sv2AutoPush);
  const setSv2AutoPush = useStudioStore((s) => s.setSv2AutoPush);
  const activeTurnId = useStudioStore((s) => s.activeTurnId);
  const activeTurnSessionId = useStudioStore((s) => s.activeTurnSessionId);
  const filePath = useStudioStore((s) => s.filePath);
  const aiSessions = useStudioStore((s) => s.aiSessions);
  const activeAiSessionId = useStudioStore((s) => s.activeAiSessionId);
  const messages = useStudioStore((s) => s.messages);
  const proposals = useStudioStore((s) => s.proposals);
  const turns = useStudioStore((s) => s.turns);
  const aiArtifacts = useStudioStore((s) => s.aiArtifacts);
  const openAiArtifact = useStudioStore((s) => s.openAiArtifact);
  const activeDiffProposalId = useStudioStore((s) => s.activeDiffProposalId);
  const activeDiffTurnId = useStudioStore((s) => s.activeDiffTurnId);
  const sendAiPrompt = useStudioStore((s) => s.sendAiPrompt);
  const killAiTurn = useStudioStore((s) => s.killAiTurn);
  const createNewAiSession = useStudioStore((s) => s.createNewAiSession);
  const switchAiSession = useStudioStore((s) => s.switchAiSession);
  const clearCurrentAiSession = useStudioStore((s) => s.clearCurrentAiSession);
  const renameAiSession = useStudioStore((s) => s.renameAiSession);
  const deleteAiSession = useStudioStore((s) => s.deleteAiSession);
  const clearAllAiSessions = useStudioStore((s) => s.clearAllAiSessions);
  const showToast = useStudioStore((s) => s.showToast);
  const acceptProposal = useStudioStore((s) => s.acceptProposal);
  const acceptProposalPartial = useStudioStore((s) => s.acceptProposalPartial);
  const rejectProposal = useStudioStore((s) => s.rejectProposal);
  const rollbackTurn = useStudioStore((s) => s.rollbackTurn);
  const setActiveDiffProposal = useStudioStore((s) => s.setActiveDiffProposal);
  const setActiveDiffTurn = useStudioStore((s) => s.setActiveDiffTurn);
  const auditionDiff = useStudioStore((s) => s.auditionDiff);
  const setModal = useStudioStore((s) => s.setModal);
  const refreshSystemInfo = useStudioStore((s) => s.refreshSystemInfo);
  const redeemInviteCode = useStudioStore((s) => s.redeemInviteCode);
  const selections = useStudioStore((s) => s.selections);
  const ast = useStudioStore((s) => s.ast);

  const [input, setInput] = useState('');
  const [recheckingAgy, setRecheckingAgy] = useState(false);
  const [inviteInput, setInviteInput] = useState('');
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteErr, setInviteErr] = useState('');
  const [ignoreSelChip, setIgnoreSelChip] = useState(false);
  const [showSessionList, setShowSessionList] = useState(false);
  const [sessionSearch, setSessionSearch] = useState('');
  const [sessionFilterSource, setSessionFilterSource] = useState<'all' | AiSource>('all');
  const [confirmClearCurrent, setConfirmClearCurrent] = useState(false);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [expandedHunkPropId, setExpandedHunkPropId] = useState<string | null>(null);
  const [hunkSelectionByProp, setHunkSelectionByProp] = useState<Record<string, Record<string, boolean>>>({});
  const scrollRef = useRef<HTMLDivElement>(null);

  const byokCfg = useMemo(
    () => (byokEnabled ? loadByokLocalConfig() : null),
    [byokEnabled, byokRevision]
  );
  const isUsingByok = Boolean(byokEnabled && byokCfg?.enabled);

  const pendingHunksByPropId = useMemo(() => {
    const map = new Map<string, ReturnType<typeof extractDiffHunks>>();
    for (const p of proposals) {
      if (p.status === 'pending') {
        map.set(p.id, extractDiffHunks(p.originalText, p.proposedText));
      }
    }
    return map;
  }, [proposals]);

  const isDesktop = isWailsDesktop();
  const useDesktopCloud = isDesktop && aiSource === 'cloud';
  const localHasAgy = Boolean(system?.ai.hasAgy);
  const cloudConnected = Boolean(desktopCloudStatus?.connected);
  const cloudAiAccess = Boolean(
    desktopCloudStatus?.aiAccess && (cloudAiStatus ? cloudAiStatus.aiAccess : true)
  );
  const cloudHasAgy = Boolean(cloudAiStatus?.status.hasAgy);
  const effectiveHasAgy = useDesktopCloud ? cloudHasAgy : localHasAgy;
  const effectiveAllowFullAccess = useDesktopCloud
    ? Boolean(cloudAiStatus?.allowAiFullAccess)
    : Boolean(system?.allowAiFullAccess);
  const aiNeedsCloudLogin = useDesktopCloud && !cloudConnected;
  const aiLockedByInvite = useDesktopCloud
    ? cloudConnected && !cloudAiAccess
    : !isDesktop && Boolean(auth?.authEnabled && auth.authenticated && auth.aiAccess === false);
  const isRegularUser = useDesktopCloud ? desktopCloudStatus?.role === 'user' : auth?.role === 'user';
  const effectiveInviteConfigured = useDesktopCloud
    ? (cloudAiStatus?.aiInviteConfigured ?? desktopCloudStatus?.aiInviteConfigured)
    : auth?.aiInviteConfigured;
  const effectiveUsername = useDesktopCloud
    ? (cloudAiStatus?.username || desktopCloudStatus?.username || 'user')
    : (auth?.username || 'user');
  const isOfflineMode = !isDesktop && engineController.getMode() === 'offline';
  const sendBlocked =
    !isUsingByok &&
    (isOfflineMode ||
      aiNeedsCloudLogin ||
      aiLockedByInvite ||
      (isDesktop && !useDesktopCloud && !localHasAgy) ||
      (useDesktopCloud && cloudConnected && cloudAiAccess && cloudAiStatus !== null && !cloudHasAgy));

  const selLabel = selectionSummary(selections, ast);
  useEffect(() => {
    setIgnoreSelChip(false);
  }, [selLabel]);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, proposals, turns]);

  useEffect(() => {
    if (rightTab === 'ai' && !isOfflineMode && !useDesktopCloud && !localHasAgy) {
      void refreshSystemInfo(false);
    }
  }, [rightTab, isOfflineMode, useDesktopCloud, localHasAgy, refreshSystemInfo]);

  useEffect(() => {
    if (rightTab === 'ai' && useDesktopCloud && cloudConnected) {
      void refreshCloudAiStatus(false);
      void desktopCloud.aiStream(true).catch(() => {});
    }
  }, [rightTab, useDesktopCloud, cloudConnected, refreshCloudAiStatus]);

  useEffect(() => {
    if (rightTab === 'ai' && effectiveHasAgy && !aiLockedByInvite && !aiNeedsCloudLogin) {
      void loadAiModels(false);
    }
  }, [rightTab, effectiveHasAgy, aiLockedByInvite, aiNeedsCloudLogin, aiSource, loadAiModels]);

  if (rightTab !== 'ai') return null;
  const pm = PERM_META[permissionMode];

  const formatModelName = (id: string) => {
    const found = aiModels.find((m) => m.id === id);
    if (found && found.name && found.name !== found.id) {
      return `${found.name} (${found.id})`;
    }
    return id;
  };
  const hasSelectedInList = !aiModel || aiModels.some((m) => m.id === aiModel);
  const activeRunMsg = activeTurnId ? messages.find((m) => m.role === 'ai' && m.turnId === activeTurnId) : undefined;
  const lastDoneAiMsg = [...messages].reverse().find((m) => m.role === 'ai' && !m.pending);
  const confirmedModelId = activeRunMsg?.model || aiLastUsedModel || '';
  const selectedModelId = aiModel || '';
  const effortControlledByModel = modelHasEffortSuffix(selectedModelId || aiDefaultModel);
  const effectiveModelId = confirmedModelId || selectedModelId || aiDefaultModel;
  const effectiveModelSource = activeRunMsg?.model
    ? '运行时已确认'
    : selectedModelId && confirmedModelId === selectedModelId
      ? '已选择 · 运行时已确认'
      : selectedModelId
        ? '已选择（待运行时确认）'
        : confirmedModelId
          ? '最近运行时已确认'
          : aiDefaultModel
            ? 'agy 默认配置（未运行）'
            : lastDoneAiMsg && !lastDoneAiMsg.model
              ? '运行时未报告'
              : '';

  const handleRedeemInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inviteInput.trim() || inviteBusy) return;
    setInviteBusy(true);
    setInviteErr('');
    try {
      if (useDesktopCloud) {
        await redeemDesktopCloudInvite(inviteInput.trim());
      } else {
        await redeemInviteCode(inviteInput.trim());
      }
      setInviteInput('');
    } catch (ex) {
      setInviteErr(ex instanceof Error ? ex.message : '邀请码验证失败');
    } finally {
      setInviteBusy(false);
    }
  };

  const handleSend = () => {
    if (!input.trim() || activeTurnId || sendBlocked) return;
    const text = input.trim();
    setInput('');
    const note = !ignoreSelChip && selLabel ? selLabel : undefined;
    void sendAiPrompt(text, note);
  };

  const activeSession = aiSessions.find((s) => s.id === activeAiSessionId) ?? null;
  const runningOtherSession =
    activeTurnId && activeTurnSessionId && activeTurnSessionId !== activeAiSessionId
      ? aiSessions.find((s) => s.id === activeTurnSessionId) ?? null
      : null;
  const currentHasHistory = Boolean(messages.length > 0 || activeSession?.conversationId);
  const savedNonEmptyCount = aiSessions.filter((s) => s.messages.length > 0 || Boolean(s.conversationId)).length;
  const filteredSessions = aiSessions.filter((s) => {
    if (isDesktop && sessionFilterSource !== 'all' && s.source !== sessionFilterSource) return false;
    const q = sessionSearch.trim().toLowerCase();
    if (!q) return true;
    if ((s.title || '').toLowerCase().includes(q)) return true;
    if ((s.lastModel || '').toLowerCase().includes(q)) return true;
    return s.messages.some((m) => (m.text || '').toLowerCase().includes(q));
  });

  const handleCopySessionMd = async (sess: (typeof aiSessions)[number]) => {
    const md = formatSessionAsMarkdown(sess, filePath);
    try {
      await navigator.clipboard.writeText(md);
      showToast('已复制该会话的 Markdown 记录到剪贴板', 'success');
    } catch {
      showToast('剪贴板写入失败，请手动选中复制', 'warn');
    }
  };

  return (
    <aside className="sidebar sidebar-right" style={width ? { width } : undefined}>
      <div className="tab-strip" style={{ justifyContent: 'space-between', padding: '0 10px', gap: 6 }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 700, fontSize: 12, minWidth: 0, overflow: 'hidden', whiteSpace: 'nowrap' }}>
          <Sparkles size={13} color="var(--accent)" style={{ flexShrink: 0 }} />
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {isUsingByok ? `BYOK · ${byokCfg?.model || '多模型'}` : 'Antigravity AI 编曲'}
          </span>
          <span className={`badge ${isUsingByok ? 'badge-success' : pm.badgeClass}`} style={{ flexShrink: 0 }}>
            {isUsingByok ? 'BYOK' : pm.tag}
          </span>
        </span>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
          <button
            type="button"
            className={`btn btn-sm ${isUsingByok ? 'btn-active' : 'btn-ghost-border'}`}
            style={{ height: 22, fontSize: 10.5, padding: '0 6px' }}
            onClick={() => setModal('byok-ai')}
            title="配置自带 API Key (OpenAI / DeepSeek / Gemini / Claude / 本地 Ollama)"
          >
            <KeyRound size={11} /> 自带 Key
          </button>
          <button className="btn btn-icon btn-sm" style={{ flexShrink: 0 }} onClick={() => setRightTab(null)} title="隐藏 AI 面板">
            <X size={13} />
          </button>
        </div>
      </div>

      {/* Desktop Local / Cloud agy Source Switcher */}
      {isDesktop && (
        <div
          data-testid="desktop-ai-source-bar"
          style={{
            padding: '6px 10px',
            borderBottom: '1px solid var(--border-subtle)',
            background: 'var(--bg-panel)',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', gap: 5 }}>
            <button
              type="button"
              data-testid="ai-source-local"
              className={`btn btn-sm ${aiSource === 'local' ? 'btn-primary' : 'btn-ghost-border'}`}
              style={{ flex: 1, justifyContent: 'center', height: 26, fontSize: 11, gap: 5 }}
              disabled={Boolean(activeTurnId)}
              title="直接调用本机 agy CLI（无需云端登录和邀请码，需本机已安装 agy）"
              onClick={() => void setAiSource('local', { explicit: true })}
            >
              <Laptop size={12} />
              <span>本机 agy</span>
              <span
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: '50%',
                  background: localHasAgy ? 'var(--success)' : 'var(--warn)',
                  display: 'inline-block',
                }}
              />
            </button>
            <button
              type="button"
              data-testid="ai-source-cloud"
              className={`btn btn-sm ${aiSource === 'cloud' ? 'btn-primary' : 'btn-ghost-border'}`}
              style={{ flex: 1, justifyContent: 'center', height: 26, fontSize: 11, gap: 5 }}
              disabled={Boolean(activeTurnId)}
              title="通过已连接的云端服务器调用云端 agy CLI（需云端账号登录与 AI 邀请码授权）"
              onClick={() => void setAiSource('cloud', { explicit: true })}
            >
              <Cloud size={12} />
              <span>云端 agy</span>
              <span
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: '50%',
                  background:
                    cloudConnected && cloudAiAccess && (cloudAiStatus ? cloudHasAgy : true)
                      ? 'var(--success)'
                      : 'var(--warn)',
                  display: 'inline-block',
                }}
              />
            </button>
          </div>
          <div style={{ fontSize: 10, color: 'var(--text-muted)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {useDesktopCloud
                ? cloudConnected
                  ? `云端: @${effectiveUsername} · ${(cloudAiStatus?.serverUrl || desktopCloudStatus?.serverUrl || '').replace(/^https?:\/\//, '')}`
                  : '云端: 未登录云端账号'
                : localHasAgy
                  ? '本机模式 · 无需登录和邀请码'
                  : '本机模式 · 未检测到 agy CLI'}
            </span>
            {useDesktopCloud && (
              <button
                type="button"
                className="btn btn-sm"
                style={{ height: 18, fontSize: 9.5, padding: '0 5px', flexShrink: 0 }}
                onClick={() => setModal('desktop-cloud')}
              >
                云端账号
              </button>
            )}
          </div>
        </div>
      )}

      {/* AI Session Bar: Current Session Switcher + New Session + Clear Session */}
      <div
        data-testid="ai-session-bar"
        style={{
          padding: '5px 10px',
          borderBottom: '1px solid var(--border-subtle)',
          background: 'var(--bg-panel)',
          display: 'flex',
          flexDirection: 'column',
          gap: 5,
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <button
            type="button"
            data-testid="ai-session-switcher-btn"
            className="btn btn-sm btn-ghost-border"
            style={{
              flex: 1,
              minWidth: 0,
              height: 24,
              padding: '0 7px',
              justifyContent: 'space-between',
              fontSize: 11,
              gap: 5,
            }}
            title={
              activeSession
                ? `当前会话: ${activeSession.title}${activeSession.conversationId ? ` (${activeSession.conversationId.slice(0, 8)})` : ' (新上下文)'} · 点击展开/收起会话列表`
                : '点击查看或切换 AI 会话记录'
            }
            onClick={() => {
              setShowSessionList((v) => !v);
              setConfirmClearCurrent(false);
              setConfirmClearAll(false);
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, minWidth: 0, overflow: 'hidden' }}>
              <History size={12} color="var(--accent)" style={{ flexShrink: 0 }} />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 600 }}>
                {activeSession?.title || DEFAULT_SESSION_TITLE}
              </span>
              {savedNonEmptyCount > 0 && (
                <span className="badge badge-info" style={{ fontSize: 9.5, padding: '0 4px', flexShrink: 0 }}>
                  {savedNonEmptyCount}
                </span>
              )}
            </span>
            {showSessionList ? <ChevronUp size={12} style={{ flexShrink: 0 }} /> : <ChevronDown size={12} style={{ flexShrink: 0 }} />}
          </button>

          <button
            type="button"
            data-testid="ai-session-new-btn"
            className="btn btn-sm btn-ghost-border"
            style={{ height: 24, padding: '0 7px', fontSize: 11, gap: 3, flexShrink: 0 }}
            title="新建空白会话（开启全新 agy 上下文，原会话自动保留在历史中）"
            disabled={!filePath}
            onClick={() => {
              setConfirmClearCurrent(false);
              createNewAiSession();
            }}
          >
            <Plus size={12} /> 新会话
          </button>

          {confirmClearCurrent ? (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 3, flexShrink: 0 }}>
              <button
                type="button"
                data-testid="ai-session-clear-confirm"
                className="btn btn-sm btn-danger"
                style={{ height: 24, padding: '0 6px', fontSize: 10.5 }}
                onClick={() => {
                  setConfirmClearCurrent(false);
                  clearCurrentAiSession();
                }}
              >
                确认清空
              </button>
              <button
                type="button"
                className="btn btn-sm"
                style={{ height: 24, padding: '0 5px', fontSize: 10.5 }}
                onClick={() => setConfirmClearCurrent(false)}
              >
                取消
              </button>
            </div>
          ) : (
            <button
              type="button"
              data-testid="ai-session-clear-btn"
              className="btn btn-icon btn-sm btn-ghost-border"
              style={{ width: 24, height: 24, flexShrink: 0 }}
              title="清空当前会话消息并重置上下文"
              disabled={!currentHasHistory || Boolean(activeTurnId && activeTurnSessionId === activeAiSessionId)}
              onClick={() => {
                if (messages.length > 0) setConfirmClearCurrent(true);
                else clearCurrentAiSession();
              }}
            >
              <Eraser size={12} />
            </button>
          )}
        </div>

        {/* Collapsible Session History Manager */}
        {showSessionList && (
          <div
            data-testid="ai-session-history-panel"
            style={{
              border: '1px solid var(--border-strong)',
              borderRadius: 8,
              background: 'var(--bg-panel-alt)',
              padding: 6,
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            {(aiSessions.length >= 3 || (isDesktop && aiSessions.some((s) => s.source === 'cloud') && aiSessions.some((s) => s.source === 'local'))) && (
              <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                {aiSessions.length >= 3 && (
                  <input
                    type="text"
                    value={sessionSearch}
                    onChange={(e) => setSessionSearch(e.target.value)}
                    placeholder="搜索历史会话标题或内容…"
                    style={{
                      flex: 1,
                      minWidth: 0,
                      height: 24,
                      fontSize: 11,
                      padding: '2px 7px',
                      borderRadius: 5,
                      border: '1px solid var(--border-subtle)',
                      background: 'var(--bg-input)',
                    }}
                  />
                )}
                {isDesktop && (
                  <div style={{ display: 'inline-flex', gap: 2, flexShrink: 0 }}>
                    {(['all', 'local', 'cloud'] as const).map((src) => (
                      <button
                        key={src}
                        type="button"
                        className={`btn btn-sm ${sessionFilterSource === src ? 'btn-primary' : 'btn-ghost-border'}`}
                        style={{ height: 22, padding: '0 6px', fontSize: 10 }}
                        onClick={() => setSessionFilterSource(src)}
                      >
                        {src === 'all' ? '全部' : src === 'cloud' ? '云端' : '本机'}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div style={{ maxHeight: 230, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 4 }}>
              {filteredSessions.length === 0 ? (
                <div style={{ fontSize: 11, color: 'var(--text-muted)', padding: '8px 4px', textAlign: 'center' }}>
                  没有匹配的会话记录
                </div>
              ) : (
                filteredSessions.map((sess) => {
                  const isCurrent = sess.id === activeAiSessionId;
                  const isRunning = Boolean(activeTurnId && activeTurnSessionId === sess.id);
                  const lastMsg = sess.messages[sess.messages.length - 1];
                  const snippet = lastMsg
                    ? (lastMsg.text || lastMsg.error || (lastMsg.tools.length ? `调用 ${lastMsg.tools[lastMsg.tools.length - 1]}` : '')).replace(/\s+/g, ' ').slice(0, 48)
                    : sess.conversationId
                      ? '已绑定 agy 历史上下文（发送消息继续）'
                      : '空白新会话';
                  const isRenaming = renamingId === sess.id;
                  return (
                    <div
                      key={sess.id}
                      data-testid={`ai-session-item-${sess.id}`}
                      onClick={() => {
                        if (isRenaming) return;
                        void switchAiSession(sess.id);
                        setShowSessionList(false);
                      }}
                      style={{
                        padding: '6px 7px',
                        borderRadius: 7,
                        border: `1px solid ${isCurrent ? 'var(--accent)' : 'var(--border-subtle)'}`,
                        background: isCurrent ? 'rgba(99,102,241,0.10)' : 'var(--bg-panel)',
                        cursor: isRenaming ? 'default' : 'pointer',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 3,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 4, justifyContent: 'space-between' }}>
                        {isRenaming ? (
                          <input
                            autoFocus
                            value={renameDraft}
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onClick={(e) => e.stopPropagation()}
                            onKeyDown={(e) => {
                              e.stopPropagation();
                              if (e.key === 'Enter') {
                                renameAiSession(sess.id, renameDraft);
                                setRenamingId(null);
                              } else if (e.key === 'Escape') {
                                setRenamingId(null);
                              }
                            }}
                            onBlur={() => {
                              if (renameDraft.trim()) renameAiSession(sess.id, renameDraft);
                              setRenamingId(null);
                            }}
                            style={{
                              flex: 1,
                              minWidth: 0,
                              height: 22,
                              fontSize: 11,
                              padding: '1px 5px',
                              borderRadius: 4,
                              border: '1px solid var(--accent)',
                              background: 'var(--bg-input)',
                            }}
                          />
                        ) : (
                          <span
                            style={{
                              fontSize: 11.5,
                              fontWeight: isCurrent ? 700 : 600,
                              color: 'var(--text-primary)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                              flex: 1,
                              minWidth: 0,
                            }}
                          >
                            {sess.title || DEFAULT_SESSION_TITLE}
                          </span>
                        )}
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2, flexShrink: 0 }} onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            className="btn btn-icon btn-sm"
                            style={{ width: 20, height: 20, padding: 0 }}
                            title="重命名会话"
                            onClick={() => {
                              setRenamingId(sess.id);
                              setRenameDraft(sess.title || DEFAULT_SESSION_TITLE);
                            }}
                          >
                            <Pencil size={10} />
                          </button>
                          {sess.messages.length > 0 && (
                            <button
                              type="button"
                              className="btn btn-icon btn-sm"
                              style={{ width: 20, height: 20, padding: 0 }}
                              title="复制会话记录 (Markdown)"
                              onClick={() => void handleCopySessionMd(sess)}
                            >
                              <Copy size={10} />
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-icon btn-sm"
                            style={{ width: 20, height: 20, padding: 0, color: 'var(--danger)' }}
                            title={isRunning ? '会话运行中，无法删除' : '删除此会话'}
                            disabled={isRunning}
                            onClick={() => deleteAiSession(sess.id)}
                          >
                            <Trash2 size={10} />
                          </button>
                        </div>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', fontSize: 9.5, color: 'var(--text-muted)' }}>
                        {isRunning && <span className="badge badge-warn" style={{ fontSize: 9, padding: '0 4px' }}>运行中</span>}
                        {isDesktop && (
                          <span className={`badge ${sess.source === 'cloud' ? 'badge-accent' : 'badge-info'}`} style={{ fontSize: 9, padding: '0 4px' }}>
                            {sess.source === 'cloud' ? '云端' : '本机'}
                          </span>
                        )}
                        {sess.conversationId && (
                          <span className="badge badge-info" style={{ fontSize: 9, padding: '0 4px' }} title={`Conversation ID: ${sess.conversationId}`}>
                            上下文已存
                          </span>
                        )}
                        {sess.lastModel && (
                          <code style={{ fontFamily: 'var(--font-mono)', fontSize: 9, maxWidth: 115, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {sess.lastModel}
                          </code>
                        )}
                        <span>{sess.messages.length} 条</span>
                        <span style={{ marginLeft: 'auto' }}>{formatRelativeSessionTime(sess.updatedAt)}</span>
                      </div>
                      <div style={{ fontSize: 10.5, color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {snippet}
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, paddingTop: 4, borderTop: '1px solid var(--border-subtle)', fontSize: 10, color: 'var(--text-muted)' }}>
              <span>已保留 {aiSessions.length}/{MAX_AI_SESSIONS} · 随乐谱持久化同步</span>
              {confirmClearAll ? (
                <div style={{ display: 'inline-flex', gap: 3 }}>
                  <button
                    type="button"
                    data-testid="ai-session-clear-all-confirm"
                    className="btn btn-sm btn-danger"
                    style={{ height: 20, padding: '0 6px', fontSize: 10 }}
                    onClick={() => {
                      setConfirmClearAll(false);
                      clearAllAiSessions('all');
                      setShowSessionList(false);
                    }}
                  >
                    确认清空全部
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{ height: 20, padding: '0 5px', fontSize: 10 }}
                    onClick={() => setConfirmClearAll(false)}
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  data-testid="ai-session-clear-all-btn"
                  className="btn btn-sm"
                  style={{ height: 20, padding: '0 6px', fontSize: 10, color: 'var(--danger)' }}
                  disabled={savedNonEmptyCount === 0 || Boolean(activeTurnId)}
                  onClick={() => setConfirmClearAll(true)}
                >
                  清空全部历史
                </button>
              )}
            </div>
          </div>
        )}

        {runningOtherSession && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 6,
              padding: '4px 7px',
              borderRadius: 6,
              background: 'var(--warn-soft)',
              border: '1px solid var(--warn)',
              fontSize: 10.5,
              color: 'var(--warn)',
            }}
          >
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              会话「{runningOtherSession.title}」正在运行中…
            </span>
            <button
              type="button"
              className="btn btn-sm btn-ghost-border"
              style={{ height: 20, padding: '0 6px', fontSize: 10, flexShrink: 0 }}
              onClick={() => void switchAiSession(runningOtherSession.id)}
            >
              查看进度
            </button>
          </div>
        )}
      </div>

      {/* 4-tier Permission & Model Bar */}
      <div
        style={{
          padding: '8px 10px',
          borderBottom: '1px solid var(--border-subtle)',
          background: permissionMode === 'host-unrestricted' ? 'var(--danger-soft)' : 'var(--bg-panel-alt)',
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {permissionMode === 'host-unrestricted' ? (
            <ShieldAlert size={14} color="var(--danger)" />
          ) : permissionMode === 'workspace-auto' ? (
            <Shield size={14} color="var(--warn)" />
          ) : (
            <ShieldCheck size={14} color="var(--accent)" />
          )}
          <select
            className="sel-compact"
            style={{ flex: 1, fontWeight: 600 }}
            value={permissionMode}
            onChange={(e) => setPermissionMode(e.target.value as PermissionMode)}
          >
            <option value="plan">{PERM_META.plan.label}</option>
            <option value="patch-review">{PERM_META['patch-review'].label}</option>
            <option value="workspace-auto">{PERM_META['workspace-auto'].label}</option>
            <option value="host-unrestricted" disabled={!effectiveAllowFullAccess || isRegularUser}>
              {PERM_META['host-unrestricted'].label}
              {isRegularUser ? ' (仅管理员)' : !effectiveAllowFullAccess ? ' (需启动参数)' : ''}
            </option>
          </select>
        </div>

        <div style={{ fontSize: 10.5, color: 'var(--text-secondary)', lineHeight: 1.35 }}>{pm.desc}</div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
          <select
            className="sel-compact"
            style={{ flex: 1, minWidth: 0 }}
            value={aiModel}
            aria-label="AI 模型选择"
            onChange={(e) => setAiModel(e.target.value)}
          >
            <option value="">
              {aiDefaultModel
                ? `默认 (${formatModelName(aiDefaultModel)})`
                : aiLastUsedModel
                  ? `默认 (上次: ${aiLastUsedModel})`
                  : '默认 (由 agy 自动决定)'}
            </option>
            {!hasSelectedInList && <option value={aiModel}>{aiModel}</option>}
            {aiModels.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id}
              </option>
            ))}
          </select>
          <button
            className="btn btn-icon btn-sm"
            style={{ width: 24, height: 24, flexShrink: 0 }}
            title={useDesktopCloud ? '刷新云端服务器 agy models 真实可用模型列表' : '刷新 agy models 真实可用模型列表'}
            disabled={aiModelsLoading || !effectiveHasAgy || aiLockedByInvite || aiNeedsCloudLogin}
            onClick={() => void loadAiModels(true)}
          >
            <RefreshCw size={11} className={aiModelsLoading ? 'spin' : undefined} />
          </button>
          <select
            className="sel-compact"
            value={aiEffort}
            disabled={effortControlledByModel}
            style={effortControlledByModel ? { opacity: 0.5, cursor: 'not-allowed' } : undefined}
            title={
              effortControlledByModel
                ? `所选模型 (${selectedModelId || aiDefaultModel}) 已内置固定思考档位，将自动省略 --effort 以防参数冲突`
                : '思考深度 (--effort)'
            }
            onChange={(e) => setAiEffort(e.target.value)}
          >
            <option value="low">低思考</option>
            <option value="medium">中思考</option>
            <option value="high">高思考</option>
            <option value="xhigh">超高思考</option>
            <option value="max">极限</option>
          </select>
          <label
            style={{
              fontSize: 10.5,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 3,
              whiteSpace: 'nowrap',
              cursor: useDesktopCloud ? 'not-allowed' : 'pointer',
              opacity: useDesktopCloud ? 0.45 : 1,
            }}
            title={
              useDesktopCloud
                ? '云端 agy 模式下无法直连本机 Synthesizer V Studio 2'
                : '独立开关：允许 AI 在全权限模式下直接推送主唱到 SV2（仍受文件名守卫保护）'
            }
          >
            <input
              type="checkbox"
              disabled={useDesktopCloud}
              checked={useDesktopCloud ? false : sv2AutoPush}
              onChange={(e) => setSv2AutoPush(e.target.checked)}
            />
            SV2直推
          </label>
        </div>

        <div
          data-testid="ai-effective-model"
          style={{
            fontSize: 10,
            color: 'var(--text-muted)',
            display: 'flex',
            alignItems: 'center',
            gap: 5,
            flexWrap: 'wrap',
            lineHeight: 1.3,
          }}
        >
          <span>当前实际模型:</span>
          {effectiveModelId ? (
            <>
              <code style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-primary)', fontSize: 10 }}>
                {formatModelName(effectiveModelId)}
              </code>
              {effectiveModelSource && <span className="badge badge-info">{effectiveModelSource}</span>}
            </>
          ) : aiModelsLoading ? (
            <span>正在读取 agy models…</span>
          ) : (
            <span>由 agy CLI 默认决定（发送后回显真实模型）</span>
          )}
          {aiModels.length > 0 && (
            <span style={{ marginLeft: 'auto', opacity: 0.75 }}>{aiModels.length} 个可用</span>
          )}
        </div>
        {aiModelsError && effectiveHasAgy && (
          <div style={{ fontSize: 10, color: 'var(--warn)', lineHeight: 1.3 }}>
            模型列表获取提示: {aiModelsError}
          </div>
        )}

        {permissionMode === 'host-unrestricted' && (
          useDesktopCloud
            ? Boolean(cloudAiStatus?.elevated)
            : Boolean(auth?.authEnabled && auth.elevated)
        ) && (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 10, color: 'var(--danger)' }}>
            <span>
              已提权至 {((useDesktopCloud ? cloudAiStatus?.elevatedUntil : auth?.elevatedUntil) || '').slice(11, 19)}
            </span>
            <button className="btn btn-sm" style={{ height: 18, fontSize: 10 }} onClick={() => setModal('elevate')}>
              续期
            </button>
          </div>
        )}

        {/* Missing agy notice (local desktop / cloud desktop / web server) */}
        {!isUsingByok && !aiNeedsCloudLogin && !aiLockedByInvite && !effectiveHasAgy && (!useDesktopCloud || !cloudAiLoading) && (
          <div style={{ fontSize: 10.5, color: 'var(--warn)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, lineHeight: 1.35, flexWrap: 'wrap' }}>
            <span style={{ flex: 1, minWidth: 140 }}>
              {isOfflineMode ? (
                <>当前为离线单机模式，切换至「在线同步」或「远端直连」后即可使用服务端 AI 编曲。</>
              ) : useDesktopCloud ? (
                cloudAiStatus?.error ? (
                  <>⚠ 云端 AI 状态获取失败：{cloudAiStatus.error}</>
                ) : cloudAiStatus?.status.disabled ? (
                  <>⚠ 云端服务端已显式关闭 AI 代理（<code>--disable-ai</code>）。</>
                ) : (
                  <>⚠ 云端服务端未检测到 <code>agy</code> CLI（请确认远端已安装且配置 <code>--agy</code>）。</>
                )
              ) : system?.ai.disabled ? (
                <>⚠ 服务端已显式关闭 AI 代理（<code>--disable-ai</code> / <code>"disableAi": true</code>）。</>
              ) : isDesktop ? (
                <>⚠ 未检测到本机 <code>agy</code> CLI（本机模式无需登录和授权，但需先在本机安装 Antigravity CLI）。</>
              ) : (
                <>⚠ 服务端未检测到 <code>agy</code> CLI（请确认服务器已安装且运行用户有权限，或配置 <code>--agy</code> / <code>"agy"</code>）。</>
              )}
            </span>
            {!isOfflineMode && (
              <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost-border"
                  style={{ height: 22, fontSize: 10, padding: '0 6px' }}
                  disabled={recheckingAgy || cloudAiLoading}
                  onClick={async () => {
                    setRecheckingAgy(true);
                    try {
                      if (useDesktopCloud) {
                        await refreshCloudAiStatus(true);
                      } else {
                        await refreshSystemInfo(true);
                      }
                    } finally {
                      setRecheckingAgy(false);
                    }
                  }}
                >
                  {recheckingAgy || cloudAiLoading ? '检测中…' : '重试检测'}
                </button>
                {isDesktop && !useDesktopCloud && (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    style={{ height: 22, fontSize: 10, padding: '0 6px' }}
                    onClick={() => void setAiSource('cloud', { explicit: true })}
                  >
                    切换云端 agy
                  </button>
                )}
                {isDesktop && useDesktopCloud && localHasAgy && (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    style={{ height: 22, fontSize: 10, padding: '0 6px' }}
                    onClick={() => void setAiSource('local', { explicit: true })}
                  >
                    切回本机 agy
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Scrollable Chat + Patch Proposals + Full-Access Turn Cards */}
      <div ref={scrollRef} className="panel-scroll">
        {/* Pending Patch Proposals (Tier 2: patch-review + Hunk-Level Partial Diff Approval) */}
        {proposals.filter((p) => p.status === 'pending').map((p) => {
          const hunks = pendingHunksByPropId.get(p.id) ?? [];
          const isHunkOpen = expandedHunkPropId === p.id;
          const selMap = hunkSelectionByProp[p.id] ?? {};
          const checkedIds = hunks
            .filter((h) => selMap[h.id] !== false)
            .map((h) => h.id);
          return (
            <div
              key={p.id}
              style={{
                border: `1.5px solid ${activeDiffProposalId === p.id ? 'var(--success)' : 'var(--accent)'}`,
                background: 'var(--bg-panel-alt)',
                borderRadius: 9,
                padding: 9,
                marginBottom: 10,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                <span className="badge badge-accent">待审批补丁 (REVIEW)</span>
                <div style={{ display: 'flex', gap: 4 }}>
                  {hunks.length > 1 && (
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost-border"
                      style={{ height: 20, fontSize: 10 }}
                      onClick={() => setExpandedHunkPropId(isHunkOpen ? null : p.id)}
                    >
                      {isHunkOpen ? '收起分块' : `分块审批 (${hunks.length})`}
                    </button>
                  )}
                  <button
                    className="btn btn-sm"
                    style={{ height: 20, fontSize: 10 }}
                    onClick={() => setActiveDiffProposal(activeDiffProposalId === p.id ? null : p.id)}
                  >
                    {activeDiffProposalId === p.id ? '隐藏高亮' : '画布对比'}
                  </button>
                </div>
              </div>
              <div style={{ fontSize: 12, marginBottom: 8 }}>{p.explanation || 'AI 提议修改乐谱'}</div>
              {isHunkOpen && hunks.length > 1 && (
                <div style={{ display: 'grid', gap: 4, marginBottom: 8, padding: 6, borderRadius: 6, background: 'var(--bg-input)', maxHeight: 160, overflowY: 'auto' }}>
                  {hunks.map((h) => {
                    const checked = selMap[h.id] !== false;
                    return (
                      <label key={h.id} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) =>
                            setHunkSelectionByProp((prev) => ({
                              ...prev,
                              [p.id]: { ...(prev[p.id] ?? {}), [h.id]: e.target.checked },
                            }))
                          }
                        />
                        <span style={{ fontFamily: 'var(--font-mono)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {h.label} (-{h.origLines.length}/+{h.propLines.length})
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                <button className="btn btn-sm btn-ghost-border" onClick={() => auditionDiff('A', p.originalAst, p.previewAst)}>
                  <Play size={11} /> 原版 A
                </button>
                <button className="btn btn-sm btn-ghost-border" onClick={() => auditionDiff('B', p.originalAst, p.previewAst)}>
                  <Play size={11} /> AI 版 B
                </button>
                {isHunkOpen && hunks.length > 1 && checkedIds.length > 0 && checkedIds.length < hunks.length ? (
                  <button
                    className="btn btn-sm btn-success"
                    style={{ marginLeft: 'auto' }}
                    onClick={() => void acceptProposalPartial(p.id, checkedIds)}
                  >
                    <Check size={11} /> 仅采纳 {checkedIds.length}/{hunks.length} 块
                  </button>
                ) : (
                  <button className="btn btn-sm btn-success" style={{ marginLeft: 'auto' }} onClick={() => void acceptProposal(p.id)}>
                    <Check size={11} /> 接受
                  </button>
                )}
                <button className="btn btn-sm btn-danger" onClick={() => void rejectProposal(p.id)}>
                  <X size={11} /> 拒绝
                </button>
              </div>
            </div>
          );
        })}

        {/* Applied Turns (Tier 3/4: workspace-auto / host-unrestricted) */}
        {turns.filter((t) => t.changed).slice(0, 5).map((t) => (
          <div
            key={t.turnId}
            style={{
              border: '1px solid var(--border-strong)',
              background: 'var(--bg-panel-alt)',
              borderRadius: 8,
              padding: 8,
              marginBottom: 8,
              opacity: t.rolledBack ? 0.55 : 1,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 4, marginBottom: 4 }}>
              <span className={`badge ${t.permission === 'host-unrestricted' ? 'badge-danger' : 'badge-warn'}`}>
                {t.rolledBack ? '已回滚' : `已自动写入 (${t.permission === 'host-unrestricted' ? 'FULL' : 'AUTO'})`}
              </span>
              {t.model && (
                <code style={{ fontSize: 9.5, color: 'var(--text-muted)', fontFamily: 'var(--font-mono)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {t.model}
                </code>
              )}
              <button
                className="btn btn-sm"
                style={{ height: 20, fontSize: 10 }}
                onClick={() => setActiveDiffTurn(activeDiffTurnId === t.turnId ? null : t.turnId)}
              >
                {activeDiffTurnId === t.turnId ? '隐藏对比' : 'Diff'}
              </button>
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginBottom: 6 }}>
              {t.prompt.slice(0, 80)}
            </div>
            <div style={{ display: 'flex', gap: 4 }}>
              <button className="btn btn-sm btn-ghost-border" onClick={() => auditionDiff('A', t.beforeAst, t.afterAst)}>
                ▶ A
              </button>
              <button className="btn btn-sm btn-ghost-border" onClick={() => auditionDiff('B', t.beforeAst, t.afterAst)}>
                ▶ B
              </button>
              {!t.rolledBack && (
                <button
                  className="btn btn-sm btn-danger"
                  style={{ marginLeft: 'auto' }}
                  onClick={() => void rollbackTurn(t.turnId)}
                >
                  <RotateCcw size={11} /> 一键回滚本轮
                </button>
              )}
            </div>
          </div>
        ))}

        {messages.length === 0 && (
          <div style={{ padding: '12px 4px', display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
              {isDesktop
                ? useDesktopCloud
                  ? <>调用已连接云端服务器的 <strong>Antigravity CLI (<code>agy</code>)</strong>，接受补丁后自动同步写入本机工作区并保留快照。</>
                  : <>直接调用本机 <strong>Antigravity CLI (<code>agy</code>)</strong>（无需登录与邀请码）搭配 Tymp MCP 工具，支持<strong>审批确认</strong>与<strong>全权限直写</strong>。</>
                : <>直接调用服务端 <strong>Antigravity CLI (<code>agy</code>)</strong> 搭配 Tymp MCP 工具（音域检查、规则校验、自动快照），支持<strong>审批确认</strong>与<strong>全权限直写</strong>双轨模式。</>}
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
              {QUICK_CHIPS.map((c) => (
                <button
                  key={c.label}
                  className="btn btn-sm btn-ghost-border"
                  onClick={() => setInput(c.prompt)}
                >
                  ✦ {c.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((m) => (
          <div key={m.id} className={`chat-msg ${m.role}`}>
            {m.role === 'ai' && (m.model || m.requestedModel || !m.pending || m.aiSource || m.permission) && (
              <div style={{ fontSize: 9.5, color: 'var(--text-muted)', marginBottom: 3, fontFamily: 'var(--font-mono)', display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                {isDesktop && m.aiSource && (
                  <span className={`badge ${m.aiSource === 'cloud' ? 'badge-accent' : 'badge-info'}`} style={{ fontSize: 9, padding: '0 4px' }}>
                    {m.aiSource === 'cloud' ? '云端' : '本机'}
                  </span>
                )}
                {m.permission && PERM_META[m.permission] && (
                  <span className={`badge ${PERM_META[m.permission].badgeClass}`} style={{ fontSize: 9, padding: '0 4px' }}>
                    {PERM_META[m.permission].tag}
                  </span>
                )}
                {m.model ? (
                  <>实际模型: {m.model}</>
                ) : m.pending ? (
                  <>{m.requestedModel ? `已请求: ${m.requestedModel}（等待运行时确认）` : '等待运行时报告模型…'}</>
                ) : (
                  <>{m.requestedModel ? `已请求: ${m.requestedModel} · 运行时未报告实际模型` : '实际模型: 运行时未报告'}</>
                )}
              </div>
            )}
            {m.thoughts.length > 0 && (
              <details style={{ marginBottom: 5 }}>
                <summary style={{ cursor: 'pointer', fontSize: 10.5, color: 'var(--text-muted)' }}>
                  思考过程 ({m.thoughts.length} 段)
                </summary>
                <div className="chat-thought">{m.thoughts.join('\n')}</div>
              </details>
            )}
            {m.tools.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: 5 }}>
                {m.tools.map((tn, i) => (
                  <span key={i} className="badge badge-info">⚙ {tn}</span>
                ))}
              </div>
            )}
            {m.toolErrors && m.toolErrors.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 3, marginBottom: 5 }}>
                {m.toolErrors.map((te, i) => (
                  <div
                    key={i}
                    style={{
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: 5,
                      padding: '4px 7px',
                      borderRadius: 6,
                      fontSize: 11,
                      background: 'var(--danger-soft)',
                      border: '1px solid var(--danger)',
                      color: 'var(--danger)',
                      lineHeight: 1.4,
                    }}
                  >
                    <AlertTriangle size={12} style={{ flexShrink: 0, marginTop: 2 }} />
                    <span>
                      <strong>{te.toolName}</strong>: {te.error}
                    </span>
                  </div>
                ))}
              </div>
            )}
            {m.text && (
              m.role === 'ai' ? (
                <MarkdownView
                  text={m.text}
                  compact
                  artifacts={[...(m.artifacts ?? []), ...aiArtifacts]}
                  onOpenArtifact={(art) => void openAiArtifact(art)}
                />
              ) : (
                <div>{m.text}</div>
              )
            )}
            {m.artifacts && m.artifacts.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5, marginTop: 6 }}>
                {m.artifacts.map((art) => (
                  <button
                    key={art.id}
                    type="button"
                    data-testid="ai-artifact-card"
                    onClick={() => void openAiArtifact(art)}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      padding: '7px 9px',
                      borderRadius: 8,
                      border: '1px solid var(--accent)',
                      background: 'var(--bg-panel-alt)',
                      color: 'var(--text-primary)',
                      cursor: 'pointer',
                      textAlign: 'left',
                    }}
                  >
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                      <FileText size={14} color="var(--accent)" style={{ flexShrink: 0 }} />
                      <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
                        <span style={{ fontSize: 12, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {art.title || art.name}
                        </span>
                        <span style={{ fontSize: 10, color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
                          {art.name} · {Math.max(1, Math.round(art.sizeBytes / 1024))} KB
                        </span>
                      </span>
                    </span>
                    <span className="badge badge-accent" style={{ flexShrink: 0 }}>
                      查看方案
                    </span>
                  </button>
                ))}
              </div>
            )}
            {m.pending && !m.text && (
              <span style={{ color: 'var(--text-muted)', fontSize: 11.5 }}>Antigravity 正在思考与编曲…</span>
            )}
            {m.error && <div style={{ color: 'var(--danger)', fontSize: 11.5, marginTop: m.text ? 4 : 0 }}>错误: {m.error}</div>}
          </div>
        ))}
      </div>

      {/* Desktop Cloud Login Gate */}
      {!isUsingByok && aiNeedsCloudLogin && (
        <div
          data-testid="desktop-cloud-ai-login-gate"
          style={{
            margin: 10,
            padding: 12,
            borderRadius: 9,
            border: '1px solid var(--accent)',
            background: 'var(--bg-panel-alt)',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, fontSize: 12.5, color: 'var(--text-primary)' }}>
            <Cloud size={14} color="var(--accent)" /> 云端 agy 需先登录云端账号
          </div>
          <div style={{ fontSize: 11, color: 'var(--text-secondary)', lineHeight: 1.45 }}>
            {desktopCloudStatus?.sessionExpired
              ? '检测到云端登录会话已过期，已自动退出。请重新登录云端服务器后继续使用云端 agy。'
              : '登录您的 Tymp 云端服务器账号（并解锁 AI 邀请码）即可使用远端服务器上的 agy 进行编曲；无需开启自动文件同步。'}
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => setModal('desktop-cloud')}
            >
              <Cloud size={12} /> 打开云端登录 / 账号设置
            </button>
            {localHasAgy && (
              <button
                type="button"
                className="btn btn-sm btn-ghost-border"
                onClick={() => void setAiSource('local', { explicit: true })}
              >
                <Laptop size={12} /> 切回本机 agy（免登录）
              </button>
            )}
          </div>
        </div>
      )}

      {/* Invite-Code Unlock Gate for Registered Accounts Without AI Permission */}
      {!isUsingByok && aiLockedByInvite && (
        <form
          onSubmit={(e) => void handleRedeemInvite(e)}
          style={{
            margin: 10,
            padding: 12,
            borderRadius: 9,
            border: '1px solid var(--warn)',
            background: 'var(--warn-soft)',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 700, fontSize: 12.5, color: 'var(--warn)' }}>
              <Lock size={14} /> {useDesktopCloud ? '云端 AI 编曲需邀请码解锁' : 'AI 辅助编曲需邀请码解锁'}
            </span>
            {useDesktopCloud && localHasAgy && (
              <button
                type="button"
                className="btn btn-sm btn-ghost-border"
                style={{ height: 20, fontSize: 10, padding: '0 6px' }}
                onClick={() => void setAiSource('local', { explicit: true })}
              >
                切回本机 agy
              </button>
            )}
          </div>
          <div style={{ fontSize: 11, color: 'var(--text-secondary)', lineHeight: 1.45 }}>
            当前账号 <strong>@{effectiveUsername}</strong> 已正常联机同步独立曲库。输入管理员发放的<strong>邀请码</strong>（即服务端 Token）即可<strong>永久解锁</strong> AI 编曲功能（服务端后续更换 Token 不影响已解锁账号）。
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <input
              type="password"
              value={inviteInput}
              onChange={(e) => { setInviteInput(e.target.value); setInviteErr(''); }}
              placeholder={effectiveInviteConfigured === false ? '服务端未配置邀请码' : '输入 AI 邀请码…'}
              disabled={inviteBusy || effectiveInviteConfigured === false}
              style={{
                flex: 1,
                minWidth: 0,
                background: 'var(--bg-input)',
                border: '1px solid var(--border-subtle)',
                borderRadius: 6,
                padding: '6px 8px',
                fontSize: 12,
              }}
            />
            <button
              type="submit"
              className="btn btn-sm btn-primary"
              disabled={inviteBusy || !inviteInput.trim() || effectiveInviteConfigured === false}
            >
              <KeyRound size={12} /> {inviteBusy ? '验证中…' : '解锁'}
            </button>
          </div>
          {inviteErr && <div style={{ fontSize: 11, color: 'var(--danger)' }}>{inviteErr}</div>}
        </form>
      )}

      {/* Input / Kill Switch Footer */}
      <div style={{ padding: 8, borderTop: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: 6 }}>
        {!ignoreSelChip && selLabel && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 6,
              padding: '3px 7px',
              borderRadius: 6,
              fontSize: 10.5,
              background: 'rgba(99,102,241,0.14)',
              border: '1px solid rgba(99,102,241,0.35)',
              color: 'var(--text-primary)',
              fontFamily: 'var(--font-mono)',
            }}
          >
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              附带选区: {selLabel}
            </span>
            <button
              className="btn btn-icon btn-sm"
              style={{ width: 16, height: 16, padding: 0 }}
              title="本次不附带选区"
              onClick={() => setIgnoreSelChip(true)}
            >
              <X size={10} />
            </button>
          </div>
        )}
        <textarea
          rows={3}
          disabled={sendBlocked}
          placeholder={
            isUsingByok
              ? `输入编曲指令（BYOK · ${byokCfg?.model || '多模型'}）… (Ctrl+Enter 发送)`
              : aiNeedsCloudLogin
                ? '请先登录云端账号后再使用云端 agy…'
                : aiLockedByInvite
                  ? '请先在上方输入邀请码解锁 AI 辅助编曲…'
                  : isDesktop && !useDesktopCloud && !localHasAgy
                    ? '未检测到本机 agy CLI（请安装本机 agy 或切换至云端 agy）…'
                    : useDesktopCloud && cloudAiStatus !== null && !cloudHasAgy
                      ? '云端服务端未检测到 agy CLI…'
                      : isOfflineMode
                        ? '离线模式下不可用 AI，请切换在线模式…'
                        : `输入编曲指令${isDesktop ? (useDesktopCloud ? '（云端 agy）' : '（本机 agy）') : ''}… (Ctrl+Enter 发送)`
          }
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
              e.preventDefault();
              handleSend();
            }
          }}
          style={{
            width: '100%',
            resize: 'none',
            background: 'var(--bg-input)',
            border: '1px solid var(--border-subtle)',
            borderRadius: 7,
            padding: '7px 9px',
            fontSize: 12,
            outline: 'none',
          }}
        />
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>
            {useDesktopCloud ? '云端审计: .tymp-audit.jsonl' : '审计日志: .tymp-audit.jsonl'}
          </span>
          {activeTurnId ? (
            <button className="btn btn-sm btn-danger" onClick={() => void killAiTurn()}>
              <OctagonX size={13} /> 终止 AI (Kill)
            </button>
          ) : (
            <button className="btn btn-sm btn-primary" onClick={handleSend} disabled={!input.trim() || sendBlocked}>
              <Send size={12} /> 发送
            </button>
          )}
        </div>
      </div>
    </aside>
  );
};
