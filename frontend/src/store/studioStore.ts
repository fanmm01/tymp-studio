import { create } from 'zustand';
import { api } from '../api/client';
import type {
  AiStreamEvent,
  AstResponse,
  AuthStatus,
  AuxMode,
  EditMode,
  InstrumentCatalog,
  MixerChannel,
  PatchProposal,
  PermissionMode,
  PitchMode,
  ProjectMeta,
  SparseLyricDraft,
  SystemInfo,
  TurnRecord,
  WorkspaceEntry,
} from '../api/types';
import type { VoiceClipboardBundle } from '../editor/auxTransaction';
import type { ShiftTabPreset } from '../editor/beatNavigation';
import {
  applyTransactionText,
  type AppliedUndo,
  type Caret,
  type Transaction,
} from '../editor/documentModel';
import { audioEngine } from '../audio/AudioEngine';

export interface SelectionRange {
  line: number;
  colStart: number;
  colEnd: number;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'ai';
  turnId?: string;
  text: string;
  thoughts: string[];
  tools: string[];
  error?: string;
  pending?: boolean;
  timestamp: string;
}

export type LeftTab = 'files' | 'outline' | 'marks' | 'chords';
export type BottomTab = 'mixer' | 'jianpu' | 'staff' | 'problems' | null;
export type RightTab = 'ai' | 'inspector' | null;
export type ModalKind =
  | null
  | 'new-score'
  | 'export'
  | 'sv2-push'
  | 'remeter'
  | 'add-track'
  | 'palette'
  | 'keymap'
  | 'elevate';

interface StudioState {
  // Boot & auth
  booted: boolean;
  auth: AuthStatus | null;
  system: SystemInfo | null;
  instruments: InstrumentCatalog | null;

  // Workspace
  files: WorkspaceEntry[];
  filePath: string;
  content: string;
  savedContent: string;
  savedSha: string;
  dirty: boolean;
  meta: ProjectMeta;
  ast: AstResponse | null;
  parseError: string;
  parseLoading: boolean;

  // Undo / Redo & Aux bookkeeping
  undoStack: AppliedUndo[];
  redoStack: AppliedUndo[];
  autoCreatedAuxLines: number[];

  // Editor state
  caret: Caret;
  selection: SelectionRange | null;
  editMode: EditMode;
  pitchMode: PitchMode;
  auxMode: AuxMode;
  shiftTabPreset: ShiftTabPreset;
  lyricGapStrategy: 'draft-sidecar' | 'extend-dash';
  globalOctaveLock: boolean;
  showGhostNotes: boolean;
  showRawSplit: boolean;
  typingAudition: boolean;
  colWidth: number;
  theme: 'dark' | 'light';
  clipboardBundle: VoiceClipboardBundle | null;

  // Layout
  leftTab: LeftTab;
  showLeft: boolean;
  bottomTab: BottomTab;
  rightTab: RightTab;
  modal: ModalKind;

  // Transport
  playing: boolean;
  playCol: number;
  playSec: number;
  tempoScale: number;
  loopEnabled: boolean;
  loopRange: [number, number];
  metronome: boolean;
  abSource: 'A' | 'B';

  // AI state
  permissionMode: PermissionMode;
  aiModel: string;
  aiEffort: string;
  sv2AutoPush: boolean;
  activeTurnId: string | null;
  messages: ChatMessage[];
  proposals: PatchProposal[];
  turns: TurnRecord[];
  activeDiffProposalId: string | null;
  activeDiffTurnId: string | null;

  // Toast
  toast: { id: number; text: string; kind: 'info' | 'warn' | 'success' | 'danger' } | null;

  // Actions
  boot: () => Promise<void>;
  refreshAuth: () => Promise<void>;
  refreshFiles: () => Promise<void>;
  openFile: (path: string) => Promise<void>;
  saveCurrentFile: (reason?: string) => Promise<void>;
  setContentRaw: (next: string, label?: string, nextCaret?: Caret) => void;
  commitTransaction: (tx: Transaction) => Promise<AstResponse | null>;
  undo: () => void;
  redo: () => void;
  setCaret: (c: Caret) => void;
  setSelection: (s: SelectionRange | null) => void;
  setEditMode: (m: EditMode) => void;
  toggleEditMode: () => void;
  setPitchMode: (m: PitchMode) => void;
  cyclePitchMode: () => void;
  setAuxMode: (m: AuxMode) => void;
  cycleAuxMode: () => void;
  setShiftTabPreset: (p: ShiftTabPreset) => void;
  setLyricGapStrategy: (s: 'draft-sidecar' | 'extend-dash') => void;
  toggleGlobalOctaveLock: () => void;
  toggleGhostNotes: () => void;
  toggleRawSplit: () => void;
  toggleTypingAudition: () => void;
  setColWidth: (w: number) => void;
  toggleTheme: () => void;
  setClipboardBundle: (b: VoiceClipboardBundle | null) => void;
  updateLyricDrafts: (drafts: SparseLyricDraft[]) => void;
  updateMixerChannel: (voiceIdx: number, patch: Partial<MixerChannel>) => void;
  setLeftTab: (t: LeftTab) => void;
  toggleLeft: () => void;
  setBottomTab: (t: BottomTab) => void;
  setRightTab: (t: RightTab) => void;
  setModal: (m: ModalKind) => void;
  showToast: (text: string, kind?: 'info' | 'warn' | 'success' | 'danger') => void;

  // Transport actions
  togglePlay: (fromCol?: number) => void;
  stopPlay: () => void;
  seekPlay: (col: number) => void;
  setTempoScale: (v: number) => void;
  toggleLoop: () => void;
  setLoopRange: (r: [number, number]) => void;
  toggleMetronome: () => void;
  auditionDiff: (which: 'A' | 'B', astA?: AstResponse, astB?: AstResponse) => void;

  // AI actions
  setPermissionMode: (m: PermissionMode) => void;
  setAiModel: (m: string) => void;
  setAiEffort: (e: string) => void;
  setSv2AutoPush: (v: boolean) => void;
  sendAiPrompt: (prompt: string, selectionNote?: string) => Promise<void>;
  killAiTurn: () => Promise<void>;
  handleAiEvent: (ev: AiStreamEvent) => void;
  acceptProposal: (id: string) => Promise<void>;
  rejectProposal: (id: string) => Promise<void>;
  rollbackTurn: (turnId: string) => Promise<void>;
  setActiveDiffProposal: (id: string | null) => void;
  setActiveDiffTurn: (turnId: string | null) => void;
  applyExternalReload: (path: string, source: string) => Promise<void>;
}

let parseTimer: number | null = null;
let parseSeq = 0;
let metaTimer: number | null = null;
let toastSeq = 0;
let toastTimer: number | null = null;

function persistMetaDebounced(path: string, meta: ProjectMeta) {
  if (!path) return;
  if (metaTimer) clearTimeout(metaTimer);
  metaTimer = window.setTimeout(() => {
    void api.saveMeta(path, meta).catch(() => {});
  }, 450);
}

const savedTheme = (typeof localStorage !== 'undefined' && localStorage.getItem('tymp-theme')) === 'light' ? 'light' : 'dark';
if (typeof document !== 'undefined') {
  document.documentElement.setAttribute('data-theme', savedTheme);
}

export const useStudioStore = create<StudioState>((set, get) => {
  const scheduleParse = (content: string) => {
    if (parseTimer) clearTimeout(parseTimer);
    const seq = ++parseSeq;
    set({ parseLoading: true });
    parseTimer = window.setTimeout(async () => {
      try {
        const ast = await api.parseAST(content, false);
        if (seq === parseSeq) {
          set({ ast, parseError: '', parseLoading: false });
        }
      } catch (e) {
        if (seq === parseSeq) {
          set({ parseError: e instanceof Error ? e.message : String(e), parseLoading: false });
        }
      }
    }, 24);
  };

  return {
    booted: false,
    auth: null,
    system: null,
    instruments: null,

    files: [],
    filePath: '',
    content: '',
    savedContent: '',
    savedSha: '',
    dirty: false,
    meta: { version: 1 },
    ast: null,
    parseError: '',
    parseLoading: false,

    undoStack: [],
    redoStack: [],
    autoCreatedAuxLines: [],

    caret: { line: 1, col: 0 },
    selection: null,
    editMode: 'edit',
    pitchMode: 'octave-band',
    auxMode: 'auto',
    shiftTabPreset: 'half-beat',
    lyricGapStrategy: 'draft-sidecar',
    globalOctaveLock: false,
    showGhostNotes: true,
    showRawSplit: false,
    typingAudition: true,
    colWidth: 18,
    theme: savedTheme,
    clipboardBundle: null,

    leftTab: 'files',
    showLeft: true,
    bottomTab: null,
    rightTab: 'ai',
    modal: null,

    playing: false,
    playCol: 0,
    playSec: 0,
    tempoScale: 1.0,
    loopEnabled: false,
    loopRange: [0, 32],
    metronome: false,
    abSource: 'A',

    permissionMode: 'patch-review',
    aiModel: 'flash',
    aiEffort: 'medium',
    sv2AutoPush: false,
    activeTurnId: null,
    messages: [],
    proposals: [],
    turns: [],
    activeDiffProposalId: null,
    activeDiffTurnId: null,

    toast: null,

    showToast: (text, kind = 'info') => {
      const id = ++toastSeq;
      set({ toast: { id, text, kind } });
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = window.setTimeout(() => {
        if (get().toast?.id === id) set({ toast: null });
      }, 2800);
    },

    boot: async () => {
      try {
        const auth = await api.authStatus();
        set({ auth });
        if (auth.authEnabled && !auth.authenticated) {
          set({ booted: true });
          return;
        }
        const [system, instruments, files] = await Promise.all([
          api.systemInfo(),
          api.instruments(),
          api.listFiles(''),
        ]);
        set({ system, instruments, files, booted: true });

        // Auto-open first score file in workspace
        const first =
          files.find((f) => !f.isDir && f.name.endsWith('.tymp') && !f.name.startsWith('_')) ??
          files.find((f) => !f.isDir && f.isScore);
        if (first) {
          await get().openFile(first.path);
        }
      } catch (e) {
        set({ booted: true });
        get().showToast(`初始化失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
      }
    },

    refreshAuth: async () => {
      const auth = await api.authStatus();
      set({ auth });
    },

    refreshFiles: async () => {
      try {
        const files = await api.listFiles('');
        set({ files });
      } catch (e) {
        get().showToast(`刷新文件列表失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
      }
    },

    openFile: async (path) => {
      try {
        audioEngine.stop(true);
        const res = await api.openFile(path);
        const meta: ProjectMeta = res.meta ?? { version: 1 };
        const firstVoice = res.ast?.voices?.[0];
        const pitchMode = meta.pitchMode ?? get().pitchMode;
        const auxMode = meta.auxMode ?? get().auxMode;
        audioEngine.setMixer(meta.mixer ?? {});
        set({
          filePath: res.path,
          content: res.content,
          savedContent: res.content,
          savedSha: res.sha256,
          dirty: false,
          meta,
          ast: res.ast,
          parseError: '',
          undoStack: [],
          redoStack: [],
          autoCreatedAuxLines: [],
          caret: { line: firstVoice ? firstVoice.line : 1, col: 0 },
          selection: null,
          pitchMode,
          auxMode,
          playing: false,
          playCol: 0,
          playSec: 0,
          activeDiffProposalId: null,
          activeDiffTurnId: null,
        });
      } catch (e) {
        get().showToast(`打开失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
      }
    },

    saveCurrentFile: async (reason = 'manual') => {
      const { filePath, content, dirty } = get();
      if (!filePath) return;
      try {
        // Lossless text-first invariant: send exact unmodified content buffer
        const res = await api.saveFile(filePath, content, reason);
        set({ savedContent: content, savedSha: res.sha256, dirty: false });
        get().showToast(dirty ? `已保存 ${filePath}` : `${filePath} 无改动`, 'success');
      } catch (e) {
        get().showToast(`保存失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
      }
    },

    setContentRaw: (next, label = 'Edit', nextCaret) => {
      const st = get();
      if (next === st.content) return;
      const entry: AppliedUndo = {
        label,
        beforeText: st.content,
        afterText: next,
        prevCaret: st.caret,
        nextCaret: nextCaret ?? st.caret,
      };
      const undoStack = [...st.undoStack.slice(-199), entry];
      set({
        content: next,
        dirty: next !== st.savedContent,
        undoStack,
        redoStack: [],
        caret: nextCaret ?? st.caret,
      });
      scheduleParse(next);
    },

    commitTransaction: async (tx) => {
      const st = get();
      const next = applyTransactionText(st.content, tx.ops);
      if (next === st.content) return st.ast;
      const entry: AppliedUndo = {
        label: tx.label,
        beforeText: st.content,
        afterText: next,
        prevCaret: tx.prevCaret ?? st.caret,
        nextCaret: tx.nextCaret ?? st.caret,
      };
      const autoLines = tx.autoCreatedAuxLine
        ? [...new Set([...st.autoCreatedAuxLines, tx.autoCreatedAuxLine])]
        : st.autoCreatedAuxLines;
      set({
        content: next,
        dirty: next !== st.savedContent,
        undoStack: [...st.undoStack.slice(-199), entry],
        redoStack: [],
        caret: tx.nextCaret ?? st.caret,
        autoCreatedAuxLines: autoLines,
      });
      if (tx.toast) st.showToast(tx.toast, 'info');

      const seq = ++parseSeq;
      if (parseTimer) {
        clearTimeout(parseTimer);
        parseTimer = null;
      }
      try {
        const ast = await api.parseAST(next, false);
        if (seq === parseSeq) {
          set({ ast, parseError: '', parseLoading: false });
        }
        return ast;
      } catch (e) {
        if (seq === parseSeq) {
          set({ parseError: e instanceof Error ? e.message : String(e), parseLoading: false });
        }
        return null;
      }
    },

    undo: () => {
      const st = get();
      if (!st.undoStack.length) return;
      const last = st.undoStack[st.undoStack.length - 1];
      set({
        content: last.beforeText,
        dirty: last.beforeText !== st.savedContent,
        undoStack: st.undoStack.slice(0, -1),
        redoStack: [...st.redoStack, last],
        caret: last.prevCaret,
      });
      scheduleParse(last.beforeText);
      st.showToast(`撤销: ${last.label}`, 'info');
    },

    redo: () => {
      const st = get();
      if (!st.redoStack.length) return;
      const next = st.redoStack[st.redoStack.length - 1];
      set({
        content: next.afterText,
        dirty: next.afterText !== st.savedContent,
        redoStack: st.redoStack.slice(0, -1),
        undoStack: [...st.undoStack, next],
        caret: next.nextCaret,
      });
      scheduleParse(next.afterText);
      st.showToast(`重做: ${next.label}`, 'info');
    },

    setCaret: (caret) => set({ caret }),
    setSelection: (selection) => set({ selection }),
    setEditMode: (editMode) => {
      set({ editMode });
      get().showToast(
        editMode === 'aux-ins' ? '已进入 AUX-INS 附加行/歌词插入模式 (Insert 退出)' : '已回到 EDIT 记谱模式',
        editMode === 'aux-ins' ? 'warn' : 'info'
      );
    },
    toggleEditMode: () => get().setEditMode(get().editMode === 'edit' ? 'aux-ins' : 'edit'),

    setPitchMode: (pitchMode) => {
      const meta = { ...get().meta, pitchMode };
      set({ pitchMode, meta });
      persistMetaDebounced(get().filePath, meta);
    },
    cyclePitchMode: () => {
      const order: PitchMode[] = ['octave-band', 'diatonic-roll', 'chromatic-roll'];
      const cur = order.indexOf(get().pitchMode);
      const next = order[(cur + 1) % order.length];
      get().setPitchMode(next);
      const names: Record<PitchMode, string> = {
        'octave-band': '八度阶梯 (Octave-Band)',
        'diatonic-roll': '七声音阶轮廓 (Diatonic Roll)',
        'chromatic-roll': '十二半音轮廓 (Chromatic Roll)',
      };
      get().showToast(`垂直音高视图: ${names[next]}`, 'info');
    },

    setAuxMode: (auxMode) => {
      const meta = { ...get().meta, auxMode };
      set({ auxMode, meta });
      persistMetaDebounced(get().filePath, meta);
    },
    cycleAuxMode: () => {
      const order: AuxMode[] = ['auto', 'expanded', 'compact'];
      const next = order[(order.indexOf(get().auxMode) + 1) % order.length];
      get().setAuxMode(next);
      get().showToast(`附加行显示: ${next.toUpperCase()}`, 'info');
    },

    setShiftTabPreset: (shiftTabPreset) => set({ shiftTabPreset }),
    setLyricGapStrategy: (lyricGapStrategy) => set({ lyricGapStrategy }),
    toggleGlobalOctaveLock: () => set((s) => ({ globalOctaveLock: !s.globalOctaveLock })),
    toggleGhostNotes: () => set((s) => ({ showGhostNotes: !s.showGhostNotes })),
    toggleRawSplit: () => set((s) => ({ showRawSplit: !s.showRawSplit })),
    toggleTypingAudition: () => set((s) => ({ typingAudition: !s.typingAudition })),
    setColWidth: (w) => set({ colWidth: Math.max(12, Math.min(34, w)) }),
    toggleTheme: () => {
      const next = get().theme === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      try { localStorage.setItem('tymp-theme', next); } catch { /* ignore */ }
      set({ theme: next });
    },
    setClipboardBundle: (clipboardBundle) => set({ clipboardBundle }),

    updateLyricDrafts: (lyricDrafts) => {
      const meta = { ...get().meta, lyricDrafts };
      set({ meta });
      persistMetaDebounced(get().filePath, meta);
    },

    updateMixerChannel: (voiceIdx, patch) => {
      const prev = get().meta.mixer ?? {};
      const key = String(voiceIdx);
      const cur: MixerChannel = prev[key] ?? { volume: 0.85, pan: 0, mute: false, solo: false };
      const mixer = { ...prev, [key]: { ...cur, ...patch } };
      const meta = { ...get().meta, mixer };
      audioEngine.setMixer(mixer);
      set({ meta });
      persistMetaDebounced(get().filePath, meta);
    },

    setLeftTab: (leftTab) => set({ leftTab, showLeft: true }),
    toggleLeft: () => set((s) => ({ showLeft: !s.showLeft })),
    setBottomTab: (bottomTab) => set((s) => ({ bottomTab: s.bottomTab === bottomTab ? null : bottomTab })),
    setRightTab: (rightTab) => set((s) => ({ rightTab: s.rightTab === rightTab ? null : rightTab })),
    setModal: (modal) => set({ modal }),

    // Transport
    togglePlay: (fromCol) => {
      const st = get();
      if (st.playing) {
        audioEngine.stop(true);
        set({ playing: false });
        return;
      }
      if (!st.ast) return;
      audioEngine.setMixer(st.meta.mixer ?? {});
      audioEngine.setOptions({
        tempoScale: st.tempoScale,
        loopEnabled: st.loopEnabled,
        loopRange: st.loopRange,
        metronome: st.metronome,
      });
      const start = fromCol !== undefined ? fromCol : st.playCol > 0 ? st.playCol : st.caret.col;
      set({ playing: true, playCol: start, abSource: 'A' });
      audioEngine.play(st.ast, start, (col, sec, playing) => {
        set({ playCol: col, playSec: sec, playing });
      });
    },
    stopPlay: () => {
      audioEngine.stop(false);
      set({ playing: false, playCol: 0, playSec: 0 });
    },
    seekPlay: (col) => {
      set({ playCol: col });
      if (get().playing) audioEngine.seekToCol(col);
    },
    setTempoScale: (tempoScale) => {
      audioEngine.setOptions({ tempoScale });
      set({ tempoScale });
    },
    toggleLoop: () => {
      const loopEnabled = !get().loopEnabled;
      audioEngine.setOptions({ loopEnabled });
      set({ loopEnabled });
    },
    setLoopRange: (loopRange) => {
      audioEngine.setOptions({ loopRange });
      set({ loopRange });
    },
    toggleMetronome: () => {
      const metronome = !get().metronome;
      audioEngine.setOptions({ metronome });
      set({ metronome });
    },
    auditionDiff: (which, astA, astB) => {
      const target = which === 'A' ? (astA ?? get().ast) : astB;
      if (!target) {
        get().showToast(`缺少 ${which} 版 AST 预览`, 'warn');
        return;
      }
      const start = get().caret.col;
      audioEngine.setMixer(get().meta.mixer ?? {});
      set({ playing: true, abSource: which });
      get().showToast(which === 'A' ? '正在试听 原版 (A)' : '正在试听 AI 版 (B)', 'info');
      audioEngine.play(target, start, (col, sec, playing) => {
        set({ playCol: col, playSec: sec, playing });
      });
    },

    // AI
    setPermissionMode: (m) => {
      const st = get();
      if (m === 'host-unrestricted') {
        if (!st.system?.allowAiFullAccess) {
          st.showToast('服务端未启用 --allow-ai-full-access，无法开启全权限模式', 'danger');
          return;
        }
        if (st.auth?.authEnabled && !st.auth.elevated) {
          set({ modal: 'elevate' });
          return;
        }
      }
      set({ permissionMode: m });
    },
    setAiModel: (aiModel) => set({ aiModel }),
    setAiEffort: (aiEffort) => set({ aiEffort }),
    setSv2AutoPush: (sv2AutoPush) => set({ sv2AutoPush }),

    sendAiPrompt: async (prompt, selectionNote) => {
      const st = get();
      if (!prompt.trim()) return;
      if (!st.filePath) {
        st.showToast('请先打开一个 .tymp 乐谱文件', 'warn');
        return;
      }
      const userMsg: ChatMessage = {
        id: 'u-' + Date.now(),
        role: 'user',
        text: prompt,
        thoughts: [],
        tools: [],
        timestamp: new Date().toISOString(),
      };
      set((s) => ({ messages: [...s.messages, userMsg], rightTab: 'ai' }));
      try {
        const res = await api.aiChat({
          filePath: st.filePath,
          currentText: st.content,
          prompt,
          conversationId: st.meta.conversationId,
          model: st.aiModel,
          effort: st.aiEffort,
          permission: st.permissionMode,
          sv2AutoPush: st.sv2AutoPush,
          selectionNote,
        });
        const aiMsg: ChatMessage = {
          id: 'a-' + res.turnId,
          role: 'ai',
          turnId: res.turnId,
          text: '',
          thoughts: [],
          tools: [],
          pending: true,
          timestamp: new Date().toISOString(),
        };
        set((s) => ({ activeTurnId: res.turnId, messages: [...s.messages, aiMsg] }));
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        set((s) => ({
          messages: [
            ...s.messages,
            {
              id: 'err-' + Date.now(),
              role: 'ai',
              text: '',
              thoughts: [],
              tools: [],
              error: msg,
              timestamp: new Date().toISOString(),
            },
          ],
        }));
      }
    },

    killAiTurn: async () => {
      const tid = get().activeTurnId;
      if (!tid) return;
      try {
        await api.aiKill(tid);
        set({ activeTurnId: null });
        get().showToast('已强制终止 AI 进程树', 'warn');
      } catch (e) {
        get().showToast(`终止失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
      }
    },

    handleAiEvent: (ev) => {
      set((s) => {
        const messages = [...s.messages];
        let idx = messages.findIndex((m) => m.role === 'ai' && m.turnId === ev.turnId);
        if (idx < 0 && ev.type !== 'proposal' && ev.type !== 'turn_applied') {
          messages.push({
            id: 'a-' + ev.turnId,
            role: 'ai',
            turnId: ev.turnId,
            text: '',
            thoughts: [],
            tools: [],
            pending: true,
            timestamp: ev.timestamp,
          });
          idx = messages.length - 1;
        }
        if (idx >= 0) {
          const m = { ...messages[idx] };
          if (ev.type === 'thought' && ev.text) m.thoughts = [...m.thoughts, ev.text];
          else if (ev.type === 'delta' && ev.text) m.text += ev.text;
          else if (ev.type === 'tool_call' && ev.toolName) m.tools = [...m.tools, ev.toolName];
          else if (ev.type === 'error') {
            m.error = ev.error || ev.text || 'AI 错误';
            m.pending = false;
          } else if (ev.type === 'done') {
            m.pending = false;
          }
          messages[idx] = m;
        }

        let proposals = s.proposals;
        let activeDiffProposalId = s.activeDiffProposalId;
        if (ev.type === 'proposal' && ev.proposal) {
          proposals = [ev.proposal, ...s.proposals.filter((p) => p.id !== ev.proposal!.id)];
          activeDiffProposalId = ev.proposal.id;
        }

        let turns = s.turns;
        let activeDiffTurnId = s.activeDiffTurnId;
        if (ev.type === 'turn_applied' && ev.turn) {
          turns = [ev.turn, ...s.turns.filter((t) => t.turnId !== ev.turn!.turnId)];
          if (ev.turn.changed) activeDiffTurnId = ev.turn.turnId;
        }

        const activeTurnId =
          ev.type === 'done' || ev.type === 'error'
            ? s.activeTurnId === ev.turnId
              ? null
              : s.activeTurnId
            : s.activeTurnId;

        let meta = s.meta;
        if (ev.conversationId && ev.conversationId !== s.meta.conversationId) {
          meta = { ...s.meta, conversationId: ev.conversationId };
          persistMetaDebounced(s.filePath, meta);
        }

        return { messages, proposals, turns, activeDiffProposalId, activeDiffTurnId, activeTurnId, meta };
      });
    },

    acceptProposal: async (id) => {
      try {
        const p = await api.aiAcceptProposal(id);
        const st = get();
        if (p.filePath === st.filePath) {
          const entry: AppliedUndo = {
            label: `AI 补丁: ${p.explanation.slice(0, 24)}`,
            beforeText: st.content,
            afterText: p.proposedText,
            prevCaret: st.caret,
            nextCaret: st.caret,
          };
          set({
            content: p.proposedText,
            savedContent: p.proposedText,
            dirty: false,
            undoStack: [...st.undoStack.slice(-199), entry],
            redoStack: [],
            ast: p.previewAst ?? st.ast,
            activeDiffProposalId: st.activeDiffProposalId === id ? null : st.activeDiffProposalId,
            proposals: st.proposals.map((x) => (x.id === id ? { ...x, status: 'accepted' } : x)),
          });
        }
        get().showToast('已接受 AI 补丁并写入 Undo 栈', 'success');
      } catch (e) {
        get().showToast(`接受补丁失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
      }
    },

    rejectProposal: async (id) => {
      try {
        await api.aiRejectProposal(id);
        set((s) => ({
          proposals: s.proposals.map((x) => (x.id === id ? { ...x, status: 'rejected' } : x)),
          activeDiffProposalId: s.activeDiffProposalId === id ? null : s.activeDiffProposalId,
        }));
        get().showToast('已拒绝 AI 补丁', 'info');
      } catch (e) {
        get().showToast(`拒绝失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
      }
    },

    rollbackTurn: async (turnId) => {
      try {
        const tr = await api.aiRollbackTurn(turnId);
        const st = get();
        if (tr.filePath === st.filePath && tr.beforeText !== undefined) {
          const ast = await api.parseAST(tr.beforeText, false);
          set({
            content: tr.beforeText,
            savedContent: tr.beforeText,
            dirty: false,
            ast,
            turns: st.turns.map((x) => (x.turnId === turnId ? { ...x, rolledBack: true } : x)),
            activeDiffTurnId: st.activeDiffTurnId === turnId ? null : st.activeDiffTurnId,
          });
        }
        get().showToast('已一键回滚该轮 AI 修改', 'success');
      } catch (e) {
        get().showToast(`回滚失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
      }
    },

    setActiveDiffProposal: (activeDiffProposalId) => set({ activeDiffProposalId, activeDiffTurnId: null }),
    setActiveDiffTurn: (activeDiffTurnId) => set({ activeDiffTurnId, activeDiffProposalId: null }),

    applyExternalReload: async (path, source) => {
      const st = get();
      if (path !== st.filePath) {
        void st.refreshFiles();
        return;
      }
      try {
        const res = await api.openFile(path);
        if (res.content === st.content) return;
        const entry: AppliedUndo = {
          label: `热重载 (${source})`,
          beforeText: st.content,
          afterText: res.content,
          prevCaret: st.caret,
          nextCaret: st.caret,
        };
        set({
          content: res.content,
          savedContent: res.content,
          savedSha: res.sha256,
          dirty: false,
          ast: res.ast,
          undoStack: [...st.undoStack.slice(-199), entry],
          redoStack: [],
        });
        st.showToast(`AI (${source}) 已更新乐谱，已压入 Undo 栈 (Ctrl+Z 可撤)`, 'success');
      } catch {
        // ignore transient errors
      }
    },
  };
});
