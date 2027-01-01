import { create } from 'zustand';
import { api, desktopCloud, desktopExternal, engineController, isWailsDesktop, svsApi, type ApiError } from '../api/client';
import {
  clearAndroidSafWorkspace,
  getNetworkStatus,
  nativeCancelApkDownload,
  nativeGetUpdateDownloadStatus,
  pickAndroidSafWorkspace,
  type NativeUpdateDownloadMode,
  type NativeUpdateDownloadState,
} from '../platform/mobileBridge';
import {
  desktopCancelUpdateDownload,
  desktopGetUpdateStatus,
  isDesktopUpdateSupported,
  type DesktopDownloadResult,
} from '../platform/desktopUpdaterBridge';
import {
  checkForAppUpdate,
  loadUpdatePrefs,
  saveUpdatePrefs,
  type UpdateCheckResult,
  type UpdatePreferences,
} from '../platform/appUpdater';
import { localWorkspace } from '../storage/opfsStore';
import type {
  AiArtifactInfo,
  AiModelInfo,
  AiSessionRecord,
  AiSource,
  AiStreamEvent,
  AstResponse,
  AuthStatus,
  AuxMode,
  ChordAccompMode,
  DesktopCloudAiStatus,
  DesktopCloudStatus,
  EditMode,
  ExternalFileEntry,
  InstrumentCatalog,
  LyricPronunciation,
  MixerChannel,
  PatchProposal,
  PermissionMode,
  PitchMode,
  ProjectMeta,
  ReverbPreset,
  SparseLyricDraft,
  SvsExpressionParams,
  SvsLanguage,
  SystemInfo,
  TurnRecord,
  WorkspaceEntry,
} from '../api/types';
import type { VoiceClipboardBundle } from '../editor/auxTransaction';
import type { ShiftTabPreset } from '../editor/beatNavigation';
import { normalizeSelections, type SelectionRange } from '../editor/selectionModel';
export type { SelectionRange };
import {
  applyTransactionText,
  type AppliedUndo,
  type Caret,
  type Transaction,
} from '../editor/documentModel';
import { syncTimestampRulers } from '../editor/timestampRuler';
import { readKeys, type GridKeys } from '../editor/gridKeys';
import {
  applySessionsToMeta,
  clearAllSessionsForScope,
  clearSessionById,
  collectSessionArtifacts,
  createEmptySession,
  DEFAULT_SESSION_TITLE,
  deleteSessionById,
  deriveSessionTitle,
  hydrateSessionsFromMeta,
  renameSessionById,
  updateSessionById,
} from '../editor/aiSessionManager';
import { audioEngine } from '../audio/AudioEngine';
import { loadByokLocalConfig, runDirectByokTurn } from '../ai/directLlmClient';
import { computeHunkMergedText, extractDiffHunks } from '../editor/hunkDiff';
import {
  applyThemeToDocument,
  getPresetMeta,
  getSystemColorScheme,
  isLightPreset,
  loadThemeSettings,
  resolveActiveTheme,
  saveThemeSettings,
  type DarkThemePreset,
  type LightThemePreset,
  type ResolvedTheme,
  type ThemeMode,
  type ThemePresetId,
} from '../themes/themeCatalog';

export interface ChatToolError {
  toolName: string;
  error: string;
}

export function modelHasEffortSuffix(modelId: string): boolean {
  const m = modelId.trim().toLowerCase();
  if (!m) return false;
  return ['-none', '-low', '-medium', '-high', '-xhigh', '-max'].some((s) => m.endsWith(s));
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'ai';
  turnId?: string;
  aiSource?: AiSource;
  permission?: PermissionMode;
  requestedModel?: string;
  model?: string; // strictly runtime-confirmed model reported by server stream events
  text: string;
  thoughts: string[];
  tools: string[];
  toolErrors?: ChatToolError[];
  artifacts?: AiArtifactInfo[];
  error?: string;
  pending?: boolean;
  timestamp: string;
}

export interface ActiveArtifactViewer {
  loading: boolean;
  info: AiArtifactInfo;
  content: string;
  error: string;
  source: AiSource;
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
  | 'elevate'
  | 'server-pair'
  | 'desktop-cloud'
  | 'theme'
  | 'settings'
  | 'app-update'
  | 'vocal-synth'
  | 'snapshots'
  | 'transpose'
  | 'byok-ai'
  | 'arranging-tools';

export type ArrangingToolsTabKind = 'stems' | 'transcribe' | 'tempo' | 'utilities';

export interface UnsavedPromptState {
  actionLabel: string;
  filePath: string;
  resolve: (choice: 'save' | 'discard' | 'cancel') => void;
}

export interface SaveConflictState {
  filePath: string;
  expectedSha256: string;
  currentSha256: string;
  reason: string;
  message: string;
  resolve?: (saved: boolean) => void;
}

export interface AppUpdateDownloadState {
  active: boolean;
  platform: 'desktop' | 'android' | null;
  mode: 'desktop' | NativeUpdateDownloadMode | '';
  phase: 'idle' | 'connecting' | 'downloading' | 'patching' | 'verifying' | 'need_permission' | 'ready' | 'error' | 'cancelled';
  downloaded: number;
  total: number;
  percent: number;
  version: string;
  fileName: string;
  bytes: number;
  bytesSaved: number;
  resumed: boolean;
  usedFallbackFull: boolean;
  fallbackNote: string;
  sha256: string;
  sha256Verified: boolean;
  readyKind: 'installer' | 'portable-zip' | 'apk' | 'web-ota' | '';
  readyDesktopFile: DesktopDownloadResult | null;
  autoLaunchOnReady: boolean;
  error: string;
}

export const INITIAL_APP_UPDATE_DOWNLOAD: AppUpdateDownloadState = {
  active: false,
  platform: null,
  mode: '',
  phase: 'idle',
  downloaded: 0,
  total: -1,
  percent: 0,
  version: '',
  fileName: '',
  bytes: 0,
  bytesSaved: 0,
  resumed: false,
  usedFallbackFull: false,
  fallbackNote: '',
  sha256: '',
  sha256Verified: false,
  readyKind: '',
  readyDesktopFile: null,
  autoLaunchOnReady: false,
  error: '',
};

interface StudioState {
  // Boot & auth
  booted: boolean;
  auth: AuthStatus | null;
  sessionExpiredNotice: string;
  system: SystemInfo | null;
  instruments: InstrumentCatalog | null;

  // Workspace
  files: WorkspaceEntry[];
  filePath: string;
  fileDisplayPath: string;
  fileIsExternal: boolean;
  recentExternalFiles: ExternalFileEntry[];
  content: string;
  savedContent: string;
  savedSha: string;
  dirty: boolean;
  saveState: '已保存' | '保存中' | '已本地保存，等待同步' | '保存失败' | '存在冲突';
  autoSaveSeconds: number;
  setAutoSaveSeconds: (seconds: number) => void;
  saveInBackground: () => void;
  meta: ProjectMeta;
  ast: AstResponse | null;
  parseError: string;
  parseLoading: boolean;

  // Undo / Redo & Aux bookkeeping
  undoStack: AppliedUndo[];
  redoStack: AppliedUndo[];
  autoCreatedAuxLines: number[];
  collapsedGroups: number[];
  gridFocusNonce: number;

  // Editor state
  caret: Caret;
  selection: SelectionRange | null;
  selections: SelectionRange[];
  selectionAnchor: Caret | null;
  editMode: EditMode;
  pitchMode: PitchMode;
  auxMode: AuxMode;
  shiftTabPreset: ShiftTabPreset;
  lyricGapStrategy: 'draft-sidecar' | 'extend-dash';
  lyricEditSession: { kind: 'inline' | 'pill'; voiceLine: number } | null;
  showLyricRuby: boolean;
  globalOctaveLock: boolean;
  showGhostNotes: boolean;
  showRawSplit: boolean;
  typingAudition: boolean;
  audioKeepAliveDither: boolean;
  moveCursorOnStop: boolean;
  autoSyncTimestamp: boolean;
  gridKeys: GridKeys;
  cascadeDeleteNoteAttachments: boolean;
  colWidth: number;
  theme: ResolvedTheme;
  themeMode: ThemeMode;
  themePreset: ThemePresetId;
  lightThemePreset: LightThemePreset;
  darkThemePreset: DarkThemePreset;
  clipboardBundle: VoiceClipboardBundle | null;

  // Layout
  leftTab: LeftTab;
  showLeft: boolean;
  bottomTab: BottomTab;
  rightTab: RightTab;
  modal: ModalKind;
  arrangingToolsTab: ArrangingToolsTabKind;

  // App APK / Desktop auto-update (Official Server -> Gitee -> GitHub) & background download state
  appUpdateResult: UpdateCheckResult | null;
  appUpdateChecking: boolean;
  appUpdatePrefs: UpdatePreferences;
  appUpdateDownload: AppUpdateDownloadState;

  // Transport
  playing: boolean;
  playCol: number;
  playSec: number;
  tempoScale: number;
  loopEnabled: boolean;
  loopRange: [number, number];
  metronome: boolean;
  countIn: boolean;
  cantoneseToneLint: boolean;
  showVirtualPiano: boolean;
  findBarMode: null | 'find' | 'replace' | 'goto';
  abSource: 'A' | 'B';

  // AI state
  byokEnabled: boolean;
  byokRevision: number;
  aiSource: AiSource;
  aiSourceExplicit: boolean;
  desktopCloudStatus: DesktopCloudStatus | null;
  cloudAiStatus: DesktopCloudAiStatus | null;
  cloudAiLoading: boolean;
  permissionMode: PermissionMode;
  aiModel: string;
  aiModels: AiModelInfo[];
  aiDefaultModel: string;
  aiLastUsedModel: string;
  aiModelsLoading: boolean;
  aiModelsError: string;
  aiEffort: string;
  sv2AutoPush: boolean;
  activeTurnId: string | null;
  activeTurnSource: AiSource | null;
  activeTurnSessionId: string | null;
  activeTurnFilePath: string | null;
  aiSessions: AiSessionRecord[];
  activeAiSessionId: string | null;
  activeLocalAiSessionId: string | null;
  activeCloudAiSessionId: string | null;
  messages: ChatMessage[];
  proposals: PatchProposal[];
  turns: TurnRecord[];
  aiArtifacts: AiArtifactInfo[];
  activeArtifact: ActiveArtifactViewer | null;
  activeDiffProposalId: string | null;
  activeDiffTurnId: string | null;

  // Dialog guards (unsaved changes & optimistic-lock save conflicts)
  unsavedPrompt: UnsavedPromptState | null;
  saveConflict: SaveConflictState | null;

  // Toast
  toast: { id: number; text: string; kind: 'info' | 'warn' | 'success' | 'danger' } | null;

  // Actions
  boot: () => Promise<void>;
  refreshAuth: () => Promise<void>;
  logoutAccount: () => Promise<boolean>;
  clearSessionExpiredNotice: () => void;
  handleSessionExpired: (reason?: string) => Promise<void>;
  verifyActiveSession: () => Promise<void>;
  refreshSystemInfo: (refresh?: boolean) => Promise<void>;
  redeemInviteCode: (inviteCode: string) => Promise<boolean>;
  refreshFiles: () => Promise<void>;
  guardUnsavedChanges: (actionLabel: string) => Promise<boolean>;
  resolveUnsavedPrompt: (choice: 'save' | 'discard' | 'cancel') => void;
  resolveSaveConflict: (choice: 'reload' | 'overwrite' | 'cancel') => Promise<void>;
  clearActiveDocument: () => void;
  flushPendingMeta: (opts?: { keepalive?: boolean }) => Promise<void>;
  handleWorkspaceChangedExternal: (newRoot: string) => Promise<void>;
  openFile: (path: string, opts?: { force?: boolean }) => Promise<boolean>;
  loadOpenedResult: (res: { path: string; displayPath?: string; isExternal?: boolean; content: string; sha256: string; meta: ProjectMeta; ast: AstResponse; parseError?: string }) => void;
  switchWorkspaceDesktop: () => Promise<void>;
  openExternalTympDesktop: () => Promise<boolean>;
  saveAsExternalTympDesktop: () => Promise<boolean>;
  refreshRecentExternalFiles: () => Promise<void>;
  pickMobileWorkspace: () => Promise<void>;
  clearMobileWorkspace: () => Promise<void>;
  saveCurrentFile: (reason?: string, opts?: { force?: boolean }) => Promise<boolean>;
  setContentRaw: (next: string, label?: string, nextCaret?: Caret) => void;
  applyToolResult: (next: string, ast: AstResponse, label: string, nextCaret?: Caret, expandGroupIdx?: number) => void;
  commitTransaction: (tx: Transaction) => Promise<AstResponse | null>;
  toggleGroupCollapsed: (groupIdx: number) => void;
  expandGroup: (groupIdx: number) => void;
  requestGridFocus: () => void;
  undo: () => void;
  redo: () => void;
  setCaret: (c: Caret) => void;
  setSelection: (s: SelectionRange | null) => void;
  setSelections: (rs: SelectionRange[], anchor?: Caret | null) => void;
  clearSelections: () => void;
  setSelectionAnchor: (a: Caret | null) => void;
  setEditMode: (m: EditMode) => void;
  toggleEditMode: () => void;
  setPitchMode: (m: PitchMode) => void;
  cyclePitchMode: () => void;
  setAuxMode: (m: AuxMode) => void;
  cycleAuxMode: () => void;
  setShiftTabPreset: (p: ShiftTabPreset) => void;
  setLyricGapStrategy: (s: 'draft-sidecar' | 'extend-dash') => void;
  setLyricEditSession: (s: { kind: 'inline' | 'pill'; voiceLine: number } | null) => void;
  toggleShowLyricRuby: () => void;
  setLyricPronunciation: (entry: LyricPronunciation | { voiceLine: number; slot: number; col: number; lyricText: string; ruby: string }) => void;
  toggleGlobalOctaveLock: () => void;
  toggleGhostNotes: () => void;
  toggleRawSplit: () => void;
  toggleTypingAudition: () => void;
  setAudioKeepAliveDither: (v: boolean) => void;
  toggleAudioKeepAliveDither: () => void;
  setMoveCursorOnStop: (v: boolean) => void;
  toggleMoveCursorOnStop: () => void;
  setAutoSyncTimestamp: (v: boolean) => void;
  toggleAutoSyncTimestamp: () => void;
  setGridKeys: (keys: GridKeys) => void;
  syncTimestampRulersNow: () => Promise<void>;
  setCascadeDeleteNoteAttachments: (v: boolean) => void;
  toggleCascadeDeleteNoteAttachments: () => void;
  setColWidth: (w: number) => void;
  toggleTheme: () => void;
  setThemeMode: (mode: ThemeMode) => void;
  setThemePreset: (preset: ThemePresetId) => void;
  syncSystemTheme: (systemScheme: ResolvedTheme) => void;
  setClipboardBundle: (b: VoiceClipboardBundle | null) => void;
  updateLyricDrafts: (drafts: SparseLyricDraft[]) => void;
  updateMixerChannel: (voiceIdx: number, patch: Partial<MixerChannel>) => void;
  updateVoiceVocalConfig: (
    voiceIdx: number,
    engine: 'instrument' | 'diffsinger' | 'formant',
    singerId?: string,
    lang?: SvsLanguage
  ) => void;
  updateVocalExpression: (patch: Partial<SvsExpressionParams>) => void;
  updateAudioExtras: (opts: { reverbPreset?: ReverbPreset; chordAccompMode?: ChordAccompMode; countIn?: boolean }) => void;
  toggleCantoneseToneLint: () => void;
  toggleVirtualPiano: () => void;
  setFindBarMode: (mode: null | 'find' | 'replace' | 'goto') => void;
  setLeftTab: (t: LeftTab) => void;
  toggleLeft: () => void;
  setBottomTab: (t: BottomTab) => void;
  setRightTab: (t: RightTab) => void;
  setModal: (m: ModalKind) => void;
  openArrangingTools: (tab?: ArrangingToolsTabKind) => void;
  setAppUpdatePrefs: (patch: Partial<UpdatePreferences>) => void;
  checkAppUpdate: (opts?: { manual?: boolean; openModalOnUpdate?: boolean }) => Promise<UpdateCheckResult | null>;
  skipAppUpdateVersion: (version: string) => void;
  setAppUpdateDownload: (patch: Partial<AppUpdateDownloadState>) => void;
  resetAppUpdateDownload: () => void;
  applyNativeDownloadSnapshot: (snap: NativeUpdateDownloadState) => void;
  syncAppUpdateDownloadStatus: () => Promise<void>;
  cancelAppUpdateDownload: () => Promise<void>;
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
  setAiSource: (source: AiSource, opts?: { explicit?: boolean }) => Promise<void>;
  setDesktopCloudStatus: (st: DesktopCloudStatus | null) => void;
  refreshCloudAiStatus: (refresh?: boolean) => Promise<void>;
  redeemDesktopCloudInvite: (inviteCode: string) => Promise<boolean>;
  setPermissionMode: (m: PermissionMode) => void;
  setAiModel: (m: string) => void;
  loadAiModels: (refresh?: boolean) => Promise<void>;
  setAiEffort: (e: string) => void;
  setSv2AutoPush: (v: boolean) => void;
  sendAiPrompt: (prompt: string, selectionNote?: string) => Promise<void>;
  killAiTurn: () => Promise<void>;
  handleAiEvent: (ev: AiStreamEvent) => void;
  createNewAiSession: () => void;
  switchAiSession: (sessionId: string) => Promise<void>;
  clearCurrentAiSession: () => void;
  renameAiSession: (sessionId: string, title: string) => void;
  deleteAiSession: (sessionId: string) => void;
  clearAllAiSessions: (scope?: AiSource | 'all') => void;
  setByokEnabled: (enabled: boolean) => void;
  acceptProposal: (id: string) => Promise<void>;
  acceptProposalPartial: (id: string, acceptedHunkIds: string[]) => Promise<void>;
  rejectProposal: (id: string) => Promise<void>;
  rollbackTurn: (turnId: string) => Promise<void>;
  openAiArtifact: (artifact: AiArtifactInfo) => Promise<void>;
  closeAiArtifact: () => void;
  openAiArtifactExternal: (id: string) => Promise<void>;
  executeAiPlan: (artifact: AiArtifactInfo) => Promise<void>;
  setActiveDiffProposal: (id: string | null) => void;
  setActiveDiffTurn: (turnId: string | null) => void;
  applyExternalReload: (path: string, source: string, sha256?: string) => Promise<void>;
}

let parseTimer: ReturnType<typeof setTimeout> | null = null;
let parseSeq = 0;
let docGeneration = 0;
let byokAbortController: AbortController | null = null;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let inFlight: Promise<boolean> | null = null;
let approving = false;
let boundScope = '';
let boundIdentity = '';
let parsedContent = '';
const recentSelfSavedShas: string[] = [];
let pendingAiSend: { filePath: string; sessionId: string; source: AiSource } | null = null;
function recordSelfSavedSha(sha: string | undefined) {
  if (!sha) return;
  recentSelfSavedShas.push(sha);
  if (recentSelfSavedShas.length > 16) recentSelfSavedShas.shift();
}
function consumeSelfSavedSha(sha: string): boolean {
  const idx = recentSelfSavedShas.indexOf(sha);
  if (idx < 0) return false;
  recentSelfSavedShas.splice(idx, 1);
  return true;
}
const intervals = [0, 1, 3, 5, 10, 30];
function readDelay() {
  try {
    const value = Number(localStorage.getItem('tymp-auto-save') ?? '3');
    return intervals.includes(value) ? value : 3;
  } catch { return 3; }
}
function identity(st: StudioState, path = st.filePath) {
  return JSON.stringify([isWailsDesktop() ? 'desktop' : engineController.getMode(),
    isWailsDesktop() ? '' : engineController.getActiveScopeKey(),
    engineController.getMode() === 'hybrid' ? engineController.getActiveProfile()?.username ?? '' : st.auth?.username ?? '',
    st.system?.workspaceRoot ?? '', path]);
}
function cancelSaveTimer() {
  if (saveTimer !== undefined) clearTimeout(saveTimer);
  saveTimer = undefined;
}
function detachDocument() {
  cancelSaveTimer();
  inFlight = null;
  approving = false;
  boundIdentity = boundScope = parsedContent = '';
  recentSelfSavedShas.length = 0;
  pendingAiSend = null;
}
// If the browser refuses sessionStorage, keep the draft in this tab until re-login.
const memoryDrafts = new Map<string, {content: string; base: string}>();
const draftKey = (id: string) => 'tymp-recovery-v2:' + id;
function backup(st: StudioState) {
  if (!boundIdentity || !st.dirty || isWailsDesktop() || engineController.getMode() !== 'remote') return false;
  try {
    sessionStorage.setItem(draftKey(boundIdentity), JSON.stringify({ content: st.content, base: st.savedSha }));
    memoryDrafts.delete(boundIdentity);
    return true;
  } catch {
    memoryDrafts.set(boundIdentity, { content: st.content, base: st.savedSha });
    return false;
  }
}
function clearDraft() {
  memoryDrafts.delete(boundIdentity);
  try { sessionStorage.removeItem(draftKey(boundIdentity)); } catch { /* unavailable */ }
}
function scheduleSave(st: StudioState) {
  cancelSaveTimer();
  if (!st.autoSaveSeconds || !st.dirty || !st.filePath || approving || st.saveConflict ||
      st.unsavedPrompt || st.saveState === '存在冲突' || boundIdentity !== identity(st)) return;
  const gen = docGeneration, version = editVersion;
  saveTimer = setTimeout(() => {
    saveTimer = undefined;
    const cur = useStudioStore.getState();
    if (gen === docGeneration && version === editVersion && cur.dirty) void cur.saveCurrentFile('autosave');
  }, st.autoSaveSeconds * 1000);
}

let editVersion = 0;
let saveSeq = 0;
let lastAckedSaveSeq = 0;
let openSeq = 0;
let modelsReqSeq = 0;
let toastSeq = 0;
let toastTimer: ReturnType<typeof setTimeout> | null = null;

interface PendingMetaEntry {
  timer: ReturnType<typeof setTimeout> | null;
  workspaceRoot: string;
  path: string;
  meta: ProjectMeta;
  identity: string;
  inFlight: boolean;
  dirtyAgain: boolean;
}

const pendingMetaMap = new Map<string, PendingMetaEntry>();

function metaKey(workspaceRoot: string, path: string): string {
  return JSON.stringify([identity(useStudioStore.getState(), path), workspaceRoot, path]);
}

function cancelPendingParse() {
  parseSeq++;
  if (parseTimer !== null) {
    clearTimeout(parseTimer);
    parseTimer = null;
  }
}

async function sendPendingMetaEntry(
  key: string,
  opts?: { keepalive?: boolean },
  onError?: (path: string, msg: string) => void
): Promise<void> {
  const entry = pendingMetaMap.get(key);
  if (!entry) return;
  if (entry.timer !== null) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  if (entry.inFlight) {
    entry.dirtyAgain = true;
    return;
  }
  entry.inFlight = true;
  entry.dirtyAgain = false;
  if (entry.identity !== identity(useStudioStore.getState(), entry.path)) {
    entry.inFlight = false;
    return;
  }
  const snapshotMeta = entry.meta;
  const { workspaceRoot, path } = entry;
  try {
    await api.saveMeta(path, snapshotMeta, {
      workspaceRoot: workspaceRoot || undefined,
      keepalive: opts?.keepalive,
    });
    const cur = pendingMetaMap.get(key);
    if (!cur) return;
    cur.inFlight = false;
    if (cur.dirtyAgain || cur.meta !== snapshotMeta) {
      await sendPendingMetaEntry(key, opts, onError);
    } else {
      pendingMetaMap.delete(key);
    }
  } catch (e) {
    const cur = pendingMetaMap.get(key);
    if (cur) {
      // Keep entry in map so it retries on next save / switch instead of silently dropping!
      cur.inFlight = false;
      cur.dirtyAgain = true;
    }
    const ae = e as ApiError;
    if (ae?.status !== 409) {
      onError?.(path, e instanceof Error ? e.message : String(e));
    } else {
      pendingMetaMap.delete(key);
    }
  }
}

/** Exposed strictly for deterministic unit tests to reset module-scoped timers/counters. */
export function __resetStoreInternalTimersForTest() {
  memoryDrafts.clear();
  cancelPendingParse();
  for (const entry of pendingMetaMap.values()) {
    if (entry.timer !== null) clearTimeout(entry.timer);
  }
  pendingMetaMap.clear();
  detachDocument();
  docGeneration = 0;
  editVersion = 0;
  saveSeq = 0;
  lastAckedSaveSeq = 0;
  openSeq = 0;
}

const LEGACY_FAKE_AI_MODELS = new Set(['flash', 'flash_lite', 'pro']);
const CASCADE_DELETE_STORAGE_KEY = 'tymp-cascade-delete-attachments';
const AUDIO_KEEP_ALIVE_STORAGE_KEY = 'tymp_audio_keep_alive_dither';
const MOVE_CURSOR_ON_STOP_STORAGE_KEY = 'tymp_move_cursor_on_stop';
const AUTO_SYNC_TIMESTAMP_STORAGE_KEY = 'tymp_auto_sync_timestamp';
function loadBoolPref(key: string, defaultVal: boolean): boolean {
  if (typeof localStorage === 'undefined') return defaultVal;
  try {
    const raw = localStorage.getItem(key);
    if (raw === '0' || raw === 'false') return false;
    if (raw === '1' || raw === 'true') return true;
    return defaultVal;
  } catch {
    return defaultVal;
  }
}

function saveBoolPref(key: string, v: boolean) {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(key, v ? '1' : '0');
  } catch { /* ignore storage errors */ }
}

function loadCascadeDeletePref(): boolean {
  return loadBoolPref(CASCADE_DELETE_STORAGE_KEY, true);
}
function saveCascadeDeletePref(v: boolean) {
  saveBoolPref(CASCADE_DELETE_STORAGE_KEY, v);
}

const initialAudioKeepAliveDither = loadBoolPref(AUDIO_KEEP_ALIVE_STORAGE_KEY, true);
const initialMoveCursorOnStop = loadBoolPref(MOVE_CURSOR_ON_STOP_STORAGE_KEY, true);
const initialAutoSyncTimestamp = loadBoolPref(AUTO_SYNC_TIMESTAMP_STORAGE_KEY, true);

audioEngine.setOptions?.({ keepAliveDither: initialAudioKeepAliveDither });
audioEngine.setSvsFetcher?.((req) => svsApi.renderPhrase(req));
const AI_SOURCE_STORAGE_KEY = 'tymp-desktop-ai-source';

function loadSavedDesktopAiSource(): { source: AiSource; explicit: boolean } {
  if (typeof localStorage === 'undefined') return { source: 'local', explicit: false };
  try {
    const raw = (localStorage.getItem(AI_SOURCE_STORAGE_KEY) || '').trim();
    if (raw === 'local' || raw === 'cloud') {
      return { source: raw, explicit: true };
    }
  } catch {
    // ignore
  }
  return { source: 'local', explicit: false };
}

function modelStorageKey(source: AiSource): string {
  return source === 'cloud' ? 'tymp-cloud-ai-model' : 'tymp-ai-model';
}

function loadSavedAiModel(source: AiSource = 'local'): string {
  if (typeof localStorage === 'undefined') return '';
  const key = modelStorageKey(source);
  try {
    const raw = (localStorage.getItem(key) || '').trim();
    if (!raw || LEGACY_FAKE_AI_MODELS.has(raw)) {
      if (raw) localStorage.removeItem(key);
      return '';
    }
    return raw;
  } catch {
    return '';
  }
}

const initialDesktopAiSource = loadSavedDesktopAiSource();

const initialThemeSettings = loadThemeSettings();
const initialResolvedTheme = resolveActiveTheme(initialThemeSettings, getSystemColorScheme());
applyThemeToDocument(initialResolvedTheme.resolved, initialResolvedTheme.presetId);

export const useStudioStore = create<StudioState>((set, get) => {
  const persistMetaDebounced = (path: string, meta: ProjectMeta) => {
    if (!path) return;
    const wsRoot = get().system?.workspaceRoot ?? '';
    const key = metaKey(wsRoot, path);
    const prev = pendingMetaMap.get(key);
    if (prev?.timer !== null && prev?.timer !== undefined) {
      clearTimeout(prev.timer);
    }
    const entry: PendingMetaEntry = {
      timer: null,
      workspaceRoot: wsRoot,
      identity: identity(get(), path),
      path,
      meta,
      inFlight: prev?.inFlight ?? false,
      dirtyAgain: prev?.inFlight ? true : false,
    };
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void sendPendingMetaEntry(key, undefined, (p, msg) => {
        get().showToast(`侧车元数据保存失败 (${p}): ${msg}（切谱或保存时将重试）`, 'warn');
      });
    }, 450);
    pendingMetaMap.set(key, entry);
  };

  const persistMetaImmediate = (path: string, meta: ProjectMeta) => {
    if (!path) return;
    const wsRoot = get().system?.workspaceRoot ?? '';
    const key = metaKey(wsRoot, path);
    const prev = pendingMetaMap.get(key);
    if (prev?.timer !== null && prev?.timer !== undefined) {
      clearTimeout(prev.timer);
    }
    pendingMetaMap.set(key, {
      timer: null,
      workspaceRoot: wsRoot,
      identity: identity(get(), path),
      path,
      meta,
      inFlight: prev?.inFlight ?? false,
      dirtyAgain: prev?.inFlight ? true : false,
    });
    void sendPendingMetaEntry(key, undefined, (p, msg) => {
      get().showToast(`侧车元数据保存失败 (${p}): ${msg}`, 'warn');
    });
  };

  const flushAllPendingMeta = async (opts?: { keepalive?: boolean; workspaceRoot?: string }) => {
    const keys = [...pendingMetaMap.keys()].filter((k) => {
      if (!opts?.workspaceRoot) return true;
      return pendingMetaMap.get(k)?.workspaceRoot === opts.workspaceRoot;
    });
    await Promise.all(
      keys.map((k) =>
        sendPendingMetaEntry(k, { keepalive: opts?.keepalive }, (p, msg) => {
          if (!opts?.keepalive) {
            get().showToast(`侧车元数据保存失败 (${p}): ${msg}`, 'warn');
          }
        })
      )
    );
  };

  const scheduleParse = (content: string) => {
    if (parseTimer !== null) {
      clearTimeout(parseTimer);
      parseTimer = null;
    }
    const seq = ++parseSeq;
    const gen = docGeneration;
    const targetPath = get().filePath;
    set({ parseLoading: true });
    // Adaptive debounce: fast 24ms for normal scores, 150ms for multi-MB mega-scores
    const delay = content.length > 500_000 ? 150 : 24;
    parseTimer = setTimeout(async () => {
      parseTimer = null;
      try {
        const ast = await api.parseAST(content, false);
        const cur = get();
        // Guard against stale AST from a previously opened file or superseded edit (#8)
        if (seq === parseSeq && docGeneration === gen && cur.filePath === targetPath && cur.content === content) {
          parsedContent = content;
          set({ ast, parseError: '', parseLoading: false });
        }
      } catch (e) {
        const cur = get();
        if (seq === parseSeq && docGeneration === gen && cur.filePath === targetPath && cur.content === content) {
          set({ parseError: e instanceof Error ? e.message : String(e), parseLoading: false });
        }
      }
    }, delay);
  };

  const computeInitialCollapsed = (ast: AstResponse | null): number[] => {
    if (!ast || (ast.groups?.length ?? 0) <= 2) return [];
    const out: number[] = [];
    for (const g of ast.groups) {
      const gv = (ast.voices ?? []).filter((v) => v.groupIdx === g.index);
      const hasAnyNote = gv.some((v) => !v.isEmpty && v.notes.length > 0);
      // Keep the very first group of each work expanded; fold purely empty continuation groups
      const isFirstInWork = ast.groups.find((x) => x.work === g.work)?.index === g.index;
      if (!hasAnyNote && !isFirstInWork) out.push(g.index);
    }
    return out;
  };

  const pickInitialVoice = (ast: AstResponse | null) => {
    const vs = [...(ast?.voices ?? [])].sort((a, b) => a.line - b.line);
    return (
      vs.find((v) => v.isMelody && !v.isEmpty) ??
      vs.find((v) => v.isMelody) ??
      vs.find((v) => !v.isEmpty) ??
      vs[0]
    );
  };

  let expiringSession = false;
  let verifyingSession = false;


  return {
    booted: false,
    auth: null,
    sessionExpiredNotice: '',
    system: null,
    instruments: null,

    files: [],
    filePath: '',
    fileDisplayPath: '',
    fileIsExternal: false,
    recentExternalFiles: [],
    content: '',
    savedContent: '',
    savedSha: '',
    dirty: false,
    saveState: '已保存',
    autoSaveSeconds: readDelay(),
    setAutoSaveSeconds: (seconds) => {
      if (!intervals.includes(seconds)) return;
      try { localStorage.setItem('tymp-auto-save', String(seconds)); } catch { /* unavailable */ }
      set({ autoSaveSeconds: seconds });
    },
    saveInBackground: () => {
      const st = get();
      if (!st.dirty || !st.autoSaveSeconds || !st.filePath || st.unsavedPrompt) return;
      backup(st);
      void st.saveCurrentFile('autosave');
    },
    meta: { version: 1 },
    ast: null,
    parseError: '',
    parseLoading: false,

    undoStack: [],
    redoStack: [],
    autoCreatedAuxLines: [],
    collapsedGroups: [],
    gridFocusNonce: 0,

    caret: { line: 1, col: 0 },
    selection: null,
    selections: [],
    selectionAnchor: null,
    editMode: 'edit',
    pitchMode: 'octave-band',
    auxMode: 'auto',
    shiftTabPreset: 'beat-group',
    lyricGapStrategy: 'draft-sidecar',
    lyricEditSession: null,
    showLyricRuby: true,
    globalOctaveLock: false,
    showGhostNotes: true,
    showRawSplit: false,
    typingAudition: true,
    audioKeepAliveDither: initialAudioKeepAliveDither,
    moveCursorOnStop: initialMoveCursorOnStop,
    autoSyncTimestamp: initialAutoSyncTimestamp,
    gridKeys: readKeys(),
    cascadeDeleteNoteAttachments: loadCascadeDeletePref(),
    colWidth: 18,
    theme: initialResolvedTheme.resolved,
    themeMode: initialThemeSettings.mode,
    themePreset: initialResolvedTheme.presetId,
    lightThemePreset: initialThemeSettings.lightPreset,
    darkThemePreset: initialThemeSettings.darkPreset,
    clipboardBundle: null,

    leftTab: 'files',
    showLeft: true,
    bottomTab: null,
    rightTab: 'ai',
    modal: null,
    arrangingToolsTab: 'stems',

    appUpdateResult: null,
    appUpdateChecking: false,
    appUpdatePrefs: loadUpdatePrefs(),
    appUpdateDownload: { ...INITIAL_APP_UPDATE_DOWNLOAD },

    playing: false,
    playCol: 0,
    playSec: 0,
    tempoScale: 1.0,
    loopEnabled: false,
    loopRange: [0, 32],
    metronome: false,
    countIn: false,
    cantoneseToneLint: false,
    showVirtualPiano: false,
    findBarMode: null,
    abSource: 'A',

    byokEnabled: loadByokLocalConfig().enabled,
    byokRevision: 0,
    aiSource: initialDesktopAiSource.source,
    aiSourceExplicit: initialDesktopAiSource.explicit,
    desktopCloudStatus: null,
    cloudAiStatus: null,
    cloudAiLoading: false,
    permissionMode: 'patch-review',
    aiModel: loadSavedAiModel(isWailsDesktop() ? initialDesktopAiSource.source : 'local'),
    aiModels: [],
    aiDefaultModel: '',
    aiLastUsedModel: '',
    aiModelsLoading: false,
    aiModelsError: '',
    aiEffort: 'medium',
    sv2AutoPush: false,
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
    activeArtifact: null,
    activeDiffProposalId: null,
    activeDiffTurnId: null,

    unsavedPrompt: null,
    saveConflict: null,

    toast: null,

    showToast: (text, kind = 'info') => {
      const id = ++toastSeq;
      set({ toast: { id, text, kind } });
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        if (get().toast?.id === id) set({ toast: null });
      }, 2800);
    },

    boot: async () => {
      try {
        const auth = await api.authStatus();
        set({
          auth,
          ...(auth.authenticated ? { sessionExpiredNotice: '' } : {}),
        });
        if (auth.authEnabled && !auth.authenticated) {
          set({ booted: true });
          return;
        }
        const [sysRes, instRes, filesRes] = await Promise.allSettled([
          api.systemInfo(),
          api.instruments(),
          api.listFiles(''),
        ]);
        const system = sysRes.status === 'fulfilled' ? sysRes.value : get().system;
        const instruments = instRes.status === 'fulfilled' ? instRes.value : get().instruments;
        const files = filesRes.status === 'fulfilled' ? filesRes.value : [];
        if (filesRes.status === 'rejected') {
          get().showToast(
            `读取文件列表失败: ${filesRes.reason instanceof Error ? filesRes.reason.message : String(filesRes.reason)}`,
            'danger'
          );
        } else if (instRes.status === 'rejected') {
          // Optional catalog failure (e.g. headless `--core none` node without local WASM) must NOT block startup!
          get().showToast('未获取到远端乐器目录（无核心节点可正常浏览与同步乐谱）', 'info');
        }
        const useCloudInitial = isWailsDesktop() && get().aiSource === 'cloud';
        set({
          system: system ?? null,
          instruments: instruments ?? null,
          files,
          booted: true,
          ...(useCloudInitial
            ? {}
            : {
                aiDefaultModel: system?.ai?.defaultModel ?? '',
                aiLastUsedModel: system?.ai?.lastUsedModel ?? '',
                aiModels: system?.ai?.models?.length ? system.ai.models : [],
              }),
        });

        // Auto-switch desktop AI source to cloud when no explicit preference was set,
        // local agy is absent, and cloud account is already connected with AI access.
        if (isWailsDesktop()) {
          const cur = get();
          if (
            !cur.aiSourceExplicit &&
            cur.aiSource === 'local' &&
            !cur.activeTurnId &&
            system &&
            !system.ai.hasAgy &&
            cur.desktopCloudStatus?.connected &&
            cur.desktopCloudStatus.aiAccess
          ) {
            void cur.setAiSource('cloud', { explicit: false });
          } else if (cur.aiSource === 'cloud' && cur.desktopCloudStatus?.connected) {
            void cur.refreshCloudAiStatus(false);
          }
        }

        // Auto-open CLI-passed external .tymp file on desktop, or fall back to first workspace score
        if (isWailsDesktop()) {
          void get().refreshRecentExternalFiles();
          const initExt = await desktopExternal.getInitialExternalFile();
          if (initExt && initExt.path) {
            get().loadOpenedResult(initExt);
            void get().refreshRecentExternalFiles();
            return;
          }
        }
        const first =
          files.find((f) => !f.isDir && f.name.endsWith('.tymp') && !f.name.startsWith('_')) ??
          files.find((f) => !f.isDir && f.isScore);
        if (first) {
          await get().openFile(first.path, { force: true });
        }
      } catch (e) {
        set({ booted: true });
        get().showToast(`初始化失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
      }
    },

    refreshAuth: async () => {
      const auth = await api.authStatus();
      set({ auth, ...(auth.authenticated ? { sessionExpiredNotice: '' } : {}) });
    },

    logoutAccount: async () => {
      const ok = await get().guardUnsavedChanges('退出当前账号');
      if (!ok) return false;
      await get().flushPendingMeta();
      get().clearActiveDocument();
      set({ files: [], system: null });
      await api.logout();
      await get().refreshAuth();
      return true;
    },

    clearSessionExpiredNotice: () => {
      set({ sessionExpiredNotice: '' });
    },

    handleSessionExpired: async (reason) => {
      if (isWailsDesktop() || expiringSession) return;
      const st = get();
      const mode = engineController.getMode();
      if (mode === 'offline') return;
      expiringSession = true;
      cancelSaveTimer();
      try {
        // Protect any unsaved edits BEFORE leaving the editor so zero keystrokes are lost!
        let draftSavedNote = '';
        if (st.dirty && st.filePath) {
          const scopeKey = boundScope;
          if (mode === 'hybrid') {
            try {
              const saved = await localWorkspace.writeFile(
                st.filePath,
                st.content,
                'session-expired-backup',
                true,
                scopeKey
              );
              await localWorkspace.enqueueOutbox(
                {
                  path: st.filePath,
                  op: 'save',
                  content: st.content,
                  localSha256: saved.sha256,
                  baseSha256: st.savedSha || '',
                  reason: 'session-expired-backup',
                },
                scopeKey
              );
              draftSavedNote = '（未保存修改已自动存入本地离线队列，重登录后自动同步）';
            } catch {
              memoryDrafts.set(boundIdentity, { content: st.content, base: st.savedSha });
            }
          } else if (backup(st)) {
            draftSavedNote = '（未保存修改已暂存，请用原账号重新登录）';
          }
          if (!draftSavedNote) draftSavedNote = '（草稿仅保留在本页内存中，请勿刷新，用原账号重新登录）';
        }
        // The next account might have no scores. Never leave the previous buffer mounted.
        if (get().unsavedPrompt) get().resolveUnsavedPrompt('cancel');
        get().clearActiveDocument();
        set({ files: [], system: null });
        await engineController.clearActiveSessionToken();
        const notice = (reason || '登录会话已过期或失效，已自动退出，请重新登录') + draftSavedNote;
        set((prev) => ({
          auth: {
            ...(prev.auth ?? {
              authEnabled: true,
              authenticated: false,
              allowAiFullAccess: false,
              elevated: false,
              elevatedUntil: '',
            }),
            authEnabled: true,
            authenticated: false,
            username: undefined,
            role: undefined,
            aiAccess: false,
          },
          sessionExpiredNotice: notice,
          activeTurnId: null,
          playing: false,
        }));
        get().showToast(notice, 'warn');
      } finally {
        expiringSession = false;
      }
    },

    verifyActiveSession: async () => {
      if (isWailsDesktop() || verifyingSession || expiringSession) return;
      const mode = engineController.getMode();
      if (mode === 'offline') return;
      const st = get();
      if (!st.auth?.authenticated) return;
      verifyingSession = true;
      try {
        const net = await getNetworkStatus();
        if (!net.connected) return;
        const latest = await api.authStatus();
        if (latest.authEnabled && !latest.authenticated) {
          await get().handleSessionExpired('检测到登录会话已过期，已自动退出，请重新登录');
        } else if (latest.authenticated) {
          set({ auth: latest, sessionExpiredNotice: '' });
        }
      } catch {
        // Network error / transient timeout: keep current session untouched (never false-logout offline)
      } finally {
        verifyingSession = false;
      }
    },

    refreshSystemInfo: async (refresh = false) => {
      try {
        const system = await api.systemInfo(refresh);
        const isCloudActive = isWailsDesktop() && get().aiSource === 'cloud';
        set((s) => ({
          system,
          ...(isCloudActive
            ? {}
            : {
                aiDefaultModel: system.ai?.defaultModel ?? s.aiDefaultModel,
                aiLastUsedModel: system.ai?.lastUsedModel || s.aiLastUsedModel,
              }),
        }));
      } catch {
        // Keep existing system snapshot on transient probe error
      }
    },

    redeemInviteCode: async (inviteCode) => {
      const code = inviteCode.trim();
      if (!code) {
        get().showToast('请输入 AI 邀请码', 'warn');
        return false;
      }
      await api.redeemInviteCode(code);
      const auth = await api.authStatus();
      set({ auth });
      await get().refreshSystemInfo();
      if (get().system?.ai.hasAgy && auth.aiAccess !== false) {
        void get().loadAiModels(true);
      }
      get().showToast('邀请码验证成功，已为当前账号永久解锁 AI 辅助编曲', 'success');
      return true;
    },

    refreshFiles: async () => {
      try {
        const files = await api.listFiles('');
        set({ files });
      } catch (e) {
        get().showToast(`刷新文件列表失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
      }
    },

    flushPendingMeta: async (opts) => {
      await flushAllPendingMeta(opts);
    },

    guardUnsavedChanges: async (actionLabel) => {
      const gen = docGeneration;
      if (inFlight && !get().saveConflict) await inFlight;
      if (gen !== docGeneration || get().saveConflict || approving) return false;
      const st = get();
      if (!st.dirty || !st.filePath) return true;
      // Avoid stacking two unsaved prompts simultaneously
      if (st.unsavedPrompt) return false;
      const choice = await new Promise<'save' | 'discard' | 'cancel'>((resolve) => {
        set({
          unsavedPrompt: {
            actionLabel,
            filePath: st.filePath,
            resolve,
          },
        });
      });
      if (gen !== docGeneration) return false;
      if (choice === 'cancel') { scheduleSave(get()); return false; }
      if (choice === 'save') {
        const ok = await get().saveCurrentFile('before-switch');
        return ok && !get().dirty && gen === docGeneration;
      }
      cancelSaveTimer();
      clearDraft();
      return true;
    },

    resolveUnsavedPrompt: (choice) => {
      const p = get().unsavedPrompt;
      if (!p) return;
      set({ unsavedPrompt: null });
      p.resolve(choice);
    },

    resolveSaveConflict: async (choice) => {
      const c = get().saveConflict;
      if (!c) return;
      set({ saveConflict: null });
      if (choice === 'overwrite') {
        const ok = await get().saveCurrentFile(c.reason === 'autosave' ? 'manual' : c.reason, { force: true });
        c.resolve?.(ok);
      } else if (choice === 'reload') {
        if (!isWailsDesktop() && engineController.getMode() === 'hybrid') {
          try {
            await engineController.resolveConflict(c.filePath, 'use-remote');
          } catch (e) {
            get().showToast(String(e), 'danger');
            c.resolve?.(false);
            return;
          }
        }
        clearDraft();
        const loaded = await get().openFile(c.filePath, { force: true });
        if (!loaded) { backup(get()); c.resolve?.(false); return; }
        get().showToast(`已从磁盘重新加载 ${c.filePath}`, 'info');
        c.resolve?.(false);
      } else {
        c.resolve?.(false);
      }
    },

    clearActiveDocument: () => {
      get().saveConflict?.resolve?.(false);
      detachDocument();
      docGeneration++;
      editVersion++;
      openSeq++;
      lastAckedSaveSeq = saveSeq;
      cancelPendingParse();
      audioEngine.stop(false);
      audioEngine.setMixer({});
      audioEngine.setVocalConfig?.({}, {}, [], {}, {});
      audioEngine.setMixExtras?.({ reverbPreset: 'off', chordAccompMode: 'off' });
      set({
        filePath: '',
        fileDisplayPath: '',
        fileIsExternal: false,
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
        collapsedGroups: [],
        caret: { line: 1, col: 0 },
        selection: null,
        selections: [],
        selectionAnchor: null,
        lyricEditSession: null,
        playing: false,
        playCol: 0,
        playSec: 0,
        aiSessions: [],
        activeAiSessionId: null,
        activeLocalAiSessionId: null,
        activeCloudAiSessionId: null,
        messages: [],
        aiArtifacts: [],
        proposals: [],
        turns: [],
        activeDiffProposalId: null,
        activeDiffTurnId: null,
        saveConflict: null,
      });
    },

    handleWorkspaceChangedExternal: async (newRoot) => {
      const curRoot = get().system?.workspaceRoot ?? '';
      if (curRoot && newRoot && curRoot.toLowerCase() === newRoot.toLowerCase()) {
        await get().refreshFiles();
        return;
      }
      if (!await get().guardUnsavedChanges('切换到新的工作区')) return;
      // Drop stale timers targeting old workspace that is no longer active on backend
      get().clearActiveDocument();
      try {
        const [system, files] = await Promise.all([api.systemInfo(), api.listFiles('')]);
        set({ system, files });
        const first =
          files.find((f) => !f.isDir && f.isScore && f.size > 0 && !f.name.startsWith('_')) ??
          files.find((f) => !f.isDir && f.isScore);
        if (first) await get().openFile(first.path, { force: true });
      } catch {
        // ignore transient refresh failure
      }
    },

    loadOpenedResult: (res) => {
      get().saveConflict?.resolve?.(false);
      detachDocument();
      boundIdentity = identity(get(), res.path);
      boundScope = isWailsDesktop() ? '' : engineController.getActiveScopeKey();
      parsedContent = res.content;
      docGeneration++;
      editVersion++;
      lastAckedSaveSeq = saveSeq;
      cancelPendingParse();
      audioEngine.stop(true);
      const meta: ProjectMeta = res.meta ?? { version: 1 };
      const safeAst: AstResponse = {
        version: res.ast?.version ?? 1,
        parseMs: res.ast?.parseMs ?? 0,
        headWidth: res.ast?.headWidth ?? 64,
        works: res.ast?.works ?? [],
        timeSegs: res.ast?.timeSegs ?? [],
        groups: res.ast?.groups ?? [],
        rows: res.ast?.rows ?? [],
        voices: res.ast?.voices ?? [],
        chords: res.ast?.chords ?? [],
        marks: res.ast?.marks ?? [],
        directions: res.ast?.directions ?? [],
        diagnostics: res.ast?.diagnostics ?? [],
      };
      const firstVoice = pickInitialVoice(safeAst);
      const pitchMode = meta.pitchMode ?? get().pitchMode;
      const auxMode = meta.auxMode ?? get().auxMode;
      audioEngine.setMixer(meta.mixer ?? {});
      audioEngine.setVocalConfig?.(
        meta.vocalEngineByVoice ?? {},
        meta.vocalSingerByVoice ?? {},
        meta.lyricPronunciations ?? [],
        meta.vocalLangByVoice ?? {},
        meta.vocalExpression ?? {}
      );
      audioEngine.setMixExtras?.({
        reverbPreset: meta.reverbPreset ?? 'off',
        chordAccompMode: meta.chordAccompMode ?? 'off',
        countIn: get().countIn,
      });
      // Restore any remote-mode unsaved draft stashed during an automatic expired-session logout
      let restoredContent = res.content;
      let restoredDirty = false;
      let recovery: SaveConflictState | null = null;
      if (!isWailsDesktop() && (engineController.getMode() === 'remote' || memoryDrafts.has(boundIdentity))) {
        try {
          const draft = memoryDrafts.get(boundIdentity) ?? JSON.parse(sessionStorage.getItem(draftKey(boundIdentity)) || 'null');
          if (typeof draft?.content === 'string' && draft.content !== res.content) {
            restoredContent = draft.content;
            restoredDirty = true;
            if (!draft.base || draft.base !== res.sha256) {
              recovery = { filePath: res.path, reason: 'recovery', expectedSha256: draft.base ?? '',
                currentSha256: res.sha256, message: '恢复草稿期间远端版本已改变，自动保存暂停。取消可保留草稿继续比较。' };
            }
          } else if (draft) clearDraft();
        } catch { /* storage unavailable */ }
      }
      const effectiveSource: AiSource = isWailsDesktop() ? get().aiSource : 'local';
      const hydrated = hydrateSessionsFromMeta(meta, effectiveSource);
      const hydratedMeta = applySessionsToMeta(
        meta,
        hydrated.sessions,
        hydrated.activeLocalId,
        hydrated.activeCloudId
      );
      set((s) => ({
        filePath: res.path,
        fileDisplayPath: res.displayPath || res.path,
        fileIsExternal: Boolean(res.isExternal || res.path.startsWith('@ext/')),
        content: restoredContent,
        savedContent: res.content,
        savedSha: res.sha256,
        dirty: restoredDirty,
        saveConflict: recovery,
        saveState: recovery ? '存在冲突' : '已保存',
        ...(recovery ? { savedSha: recovery.expectedSha256 } : {}),
        meta: hydratedMeta,
        ast: safeAst,
        parseError: res.parseError ?? '',
        parseLoading: false,
        undoStack: [],
        redoStack: [],
        autoCreatedAuxLines: [],
        collapsedGroups: computeInitialCollapsed(safeAst),
        caret: { line: firstVoice ? firstVoice.line : (safeAst.groups[0]?.headLine ?? 1), col: 0 },
        selection: null,
        selections: [],
        selectionAnchor: null,
        lyricEditSession: null,
        pitchMode,
        auxMode,
        playing: false,
        playCol: 0,
        playSec: 0,
        aiSessions: hydrated.sessions,
        activeAiSessionId: hydrated.activeSession.id,
        activeLocalAiSessionId: hydrated.activeLocalId,
        activeCloudAiSessionId: hydrated.activeCloudId,
        messages: hydrated.activeSession.messages,
        aiArtifacts: hydrated.artifacts,
        proposals: [],
        turns: [],
        activeDiffProposalId: null,
        activeDiffTurnId: null,
        gridFocusNonce: s.gridFocusNonce + 1,
      }));
      if (restoredDirty) {
        scheduleParse(restoredContent);
        get().showToast('已自动恢复会话过期前未保存的编辑内容（请及时 Ctrl+S 保存）', 'info');
      } else if (res.parseError) {
        get().showToast(`C 核心解析告警: ${res.parseError}`, 'danger');
      } else if (res.content.length === 0) {
        get().showToast(`提示：${res.path} 当前为空文件（0 字节），可点击「+ 组/声部」新建段落组`, 'warn');
      }
    },

    openFile: async (path, opts) => {
      if (!opts?.force) {
        const ok = await get().guardUnsavedChanges(`打开 ${path}`);
        if (!ok) return false;
      }
      const startVersion = editVersion;
      const startIdentity = identity(get());
      // Flush any pending sidecar metadata (lyricDrafts / mixer) before switching (#11)
      await flushAllPendingMeta();
      const myOpen = ++openSeq;
      const startWs = get().system?.workspaceRoot ?? '';
      try {
        const res = await api.openFile(path);
        // Ignore stale openFile response if another open or workspace switch superseded it
        if (myOpen !== openSeq || editVersion !== startVersion || identity(get()) !== startIdentity || (get().system?.workspaceRoot ?? '') !== startWs) {
          return false;
        }
        get().loadOpenedResult(res);
        return true;
      } catch (e) {
        if (myOpen === openSeq) {
          get().showToast(`打开失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
        }
        return false;
      }
    },

    switchWorkspaceDesktop: async () => {
      const ok = await get().guardUnsavedChanges('切换工作区');
      if (!ok) return;
      // Flush sidecar metadata to the PREVIOUS workspace before backend switches its root (#11)
      await flushAllPendingMeta();
      try {
        const dir = await api.pickWorkspaceDirDesktop();
        if (!dir) return;
        // Immediately reset active document, history, AI proposals, and pending requests (#4)
        get().clearActiveDocument();
        const [system, files] = await Promise.all([api.systemInfo(), api.listFiles('')]);
        set({ system, files });
        const first =
          files.find((f) => !f.isDir && f.isScore && f.size > 0 && !f.name.startsWith('_')) ??
          files.find((f) => !f.isDir && f.isScore);
        if (first) {
          get().showToast(`已切换工作区: ${dir}`, 'success');
          await get().openFile(first.path, { force: true });
        } else {
          get().showToast(`已切换至空工作区: ${dir}（可新建或导入乐谱）`, 'info');
        }
      } catch (e) {
        get().showToast(`切换工作区失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
      }
    },

    refreshRecentExternalFiles: async () => {
      if (!isWailsDesktop()) return;
      const list = await desktopExternal.listRecent();
      set({ recentExternalFiles: list });
    },

    openExternalTympDesktop: async () => {
      if (!isWailsDesktop()) return false;
      const ok = await get().guardUnsavedChanges('打开外部 .tymp 乐谱');
      if (!ok) return false;
      await flushAllPendingMeta();
      try {
        const res = await desktopExternal.pickOpenTymp();
        if (!res || !res.path) return false;
        get().loadOpenedResult(res);
        void get().refreshRecentExternalFiles();
        get().showToast(`已原地打开外部乐谱: ${res.displayPath || res.path}`, 'success');
        return true;
      } catch (e) {
        get().showToast(`打开外部乐谱失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
        return false;
      }
    },

    saveAsExternalTympDesktop: async () => {
      if (!isWailsDesktop()) return false;
      const st = get();
      if (!st.content && !st.filePath) return false;
      await flushAllPendingMeta();
      const latestMeta = get().meta;
      const base = (st.filePath.split('/').pop() || 'untitled.tymp').replace(/^@ext\/[^/]+\//, '');
      try {
        const res = await desktopExternal.pickSaveAsTymp(base, st.content, JSON.stringify(latestMeta));
        if (!res || !res.path) return false;
        get().loadOpenedResult(res);
        void get().refreshRecentExternalFiles();
        get().showToast(`已另存为: ${res.displayPath || res.path}`, 'success');
        return true;
      } catch (e) {
        get().showToast(`另存为失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
        return false;
      }
    },

    pickMobileWorkspace: async () => {
      const ok = await get().guardUnsavedChanges('切换自定义本地工作区目录');
      if (!ok) return;
      await flushAllPendingMeta();
      try {
        const res = await pickAndroidSafWorkspace();
        if (!res.picked || !res.treeUri) return;
        localWorkspace.setSafWorkspace({
          treeUri: res.treeUri,
          displayName: res.displayName || 'Custom Folder',
        });
        get().clearActiveDocument();
        const [system, files] = await Promise.all([api.systemInfo(), api.listFiles('')]);
        set({ system, files });
        const first = files.find((f) => !f.isDir && f.isScore);
        if (first) {
          get().showToast(`已切换本地工作区: ${res.displayName || 'SAF 目录'}`, 'success');
          await get().openFile(first.path, { force: true });
        } else {
          get().showToast(`已切换至本地目录: ${res.displayName || 'SAF 目录'}（可直接新建 .tymp）`, 'info');
        }
      } catch (e) {
        get().showToast(`选择目录失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
      }
    },

    clearMobileWorkspace: async () => {
      const ok = await get().guardUnsavedChanges('恢复默认本地工作区');
      if (!ok) return;
      await flushAllPendingMeta();
      try {
        await clearAndroidSafWorkspace();
        localWorkspace.setSafWorkspace(null);
        get().clearActiveDocument();
        const [system, files] = await Promise.all([api.systemInfo(), api.listFiles('')]);
        set({ system, files });
        const first = files.find((f) => !f.isDir && f.isScore);
        if (first) await get().openFile(first.path, { force: true });
        get().showToast('已恢复默认内置工作区', 'info');
      } catch (e) {
        get().showToast(`恢复默认工作区失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
      }
    },

    saveCurrentFile: async (reason = 'manual', opts) => {
      const gen = docGeneration;
      const version = editVersion;
      const auto = reason === 'autosave';
      cancelSaveTimer();
      if (inFlight) {
        const ok = await inFlight;
        if (!ok || gen !== docGeneration) return false;
        if (!get().dirty) return true;
        if (auto && version !== editVersion) return false;
        return get().saveCurrentFile(reason, opts);
      }
      const st = get();
      if (st.saveConflict || approving || expiringSession || !st.filePath ||
          boundIdentity !== identity(st) || (st.auth?.authEnabled && !st.auth.authenticated)) return false;
      if (auto && (!st.autoSaveSeconds || !st.dirty || st.unsavedPrompt || st.saveState === '存在冲突')) return false;
      if (!opts?.force && !st.savedSha) {
        set({ saveState: '存在冲突' });
        st.showToast('缺少版本基线，已暂停保存，请重新打开或另存副本', 'warn');
        return false;
      }
      const run = async (): Promise<boolean> => {
        const { filePath, dirty, savedSha } = st;
        if (!filePath) return false;
        const reqGen = docGeneration;
        const reqPath = filePath;
        let reqContent = st.content;
        let autoSyncedLines = 0;
        if (st.autoSyncTimestamp && st.ast && parsedContent === reqContent && reqContent) {
          const synced = syncTimestampRulers(reqContent, st.ast, { insertMissing: false });
          if (synced.changed) {
            reqContent = synced.text;
            autoSyncedLines = synced.updatedLines;
            parsedContent = reqContent;
            set({ content: reqContent, dirty: reqContent !== st.savedContent });
          }
        }
        const reqWs = st.system?.workspaceRoot ?? '';
        const mySeq = ++saveSeq;
        set({ saveState: '保存中' });
        try {
          // Lossless text-first invariant: send exact unmodified content buffer + CAS expectedSha256 (#2, #9)
          const res = await api.saveFile(reqPath, reqContent, reason, {
            expectedSha256: opts?.force ? undefined : savedSha || undefined,
            workspaceRoot: reqWs || undefined,
            force: opts?.force,
          });
          const cur = get();
          // Reject stale save responses if user switched file/workspace or a newer save already resolved (#2)
          if (docGeneration !== reqGen || cur.filePath !== reqPath || boundIdentity !== identity(cur) || mySeq <= lastAckedSaveSeq) {
            return true;
          }
          lastAckedSaveSeq = mySeq;
          recordSelfSavedSha(res.sha256);
          const stillDirty = cur.content !== reqContent;
          set({
            savedContent: reqContent,
            savedSha: res.sha256,
            dirty: stillDirty,
            saveState: res.queued ? '已本地保存，等待同步' : '已保存',
          });
          if (!stillDirty) clearDraft();
          else backup(get());
          // Opportunistically retry/flush any pending sidecar metadata for the current file
          const mk = metaKey(reqWs, reqPath);
          if (pendingMetaMap.has(mk)) {
            void sendPendingMetaEntry(mk);
          }
          if (auto) return true;
          if (stillDirty) {
            get().showToast(`已保存较早版本 ${reqPath}，当前仍有未保存改动`, 'info');
          } else if (autoSyncedLines > 0) {
            get().showToast(`已保存 ${reqPath}（自动补全 ${autoSyncedLines} 行节拍指示）`, 'success');
          } else {
            get().showToast(dirty ? `已保存 ${reqPath}` : `${reqPath} 无改动`, 'success');
          }
          return true;
        } catch (e) {
          const ae = e as ApiError;
          const cur = get();
          if (docGeneration !== reqGen || boundIdentity !== identity(cur)) return false;
          backup(cur);
          if (ae?.status === 409) {
            cancelSaveTimer();
            inFlight = null;
            set({ saveState: '存在冲突' });
            if (ae.code !== 'conflict') {
              get().showToast('同步冲突，请先在同步面板中处理', 'warn');
              return false;
            }
            return new Promise<boolean>((resolve) => {
              set({
                saveConflict: {
                  filePath: reqPath,
                  expectedSha256: savedSha,
                  currentSha256: ae.currentSha256 ?? '',
                  reason,
                  message: ae.message || '磁盘文件已被其他标签页或外部程序修改',
                  resolve,
                },
              });
            });
          }
          set({ saveState: '保存失败' });
          if (!auto) get().showToast(`保存失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
          return false;
        }
      };
      const request = run();
      inFlight = request;
      try { return await request; }
      finally { if (inFlight === request) inFlight = null; }
    },

    setContentRaw: (next, label = 'Edit', nextCaret) => {
      const st = get();
      if (next === st.content) return;
      editVersion++;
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

    applyToolResult: (next, ast, label, nextCaret, expandGroupIdx) => {
      const st = get();
      editVersion++;
      let finalNext = next;
      if (st.autoSyncTimestamp && ast) {
        const synced = syncTimestampRulers(next, ast, { insertMissing: false });
        if (synced.changed) finalNext = synced.text;
      }
      const entry: AppliedUndo = {
        label,
        beforeText: st.content,
        afterText: finalNext,
        prevCaret: st.caret,
        nextCaret: nextCaret ?? st.caret,
      };
      const collapsedGroups =
        expandGroupIdx !== undefined
          ? st.collapsedGroups.filter((g) => g !== expandGroupIdx)
          : st.collapsedGroups;
      set({
        content: finalNext,
        dirty: finalNext !== st.savedContent,
        ast,
        parseError: '',
        undoStack: [...st.undoStack.slice(-199), entry],
        redoStack: [],
        caret: nextCaret ?? st.caret,
        collapsedGroups,
        gridFocusNonce: st.gridFocusNonce + 1,
      });
    },

    toggleGroupCollapsed: (groupIdx) =>
      set((s) => ({
        collapsedGroups: s.collapsedGroups.includes(groupIdx)
          ? s.collapsedGroups.filter((g) => g !== groupIdx)
          : [...s.collapsedGroups, groupIdx],
      })),

    expandGroup: (groupIdx) =>
      set((s) => ({
        collapsedGroups: s.collapsedGroups.filter((g) => g !== groupIdx),
      })),

    requestGridFocus: () => set((s) => ({ gridFocusNonce: s.gridFocusNonce + 1 })),

    commitTransaction: async (tx) => {
      const st = get();
      const next = applyTransactionText(st.content, tx.ops);
      if (next === st.content) {
        // Still advance caret (e.g. consecutive Backspace across spaces inside music.length)
        // without pushing a redundant undo record or re-running parseAST!
        if (tx.nextCaret && (tx.nextCaret.line !== st.caret.line || tx.nextCaret.col !== st.caret.col)) {
          set({ caret: tx.nextCaret });
        }
        return st.ast;
      }
      editVersion++;
      const entry: AppliedUndo = {
        label: tx.label,
        lyricRepair: tx.lyricRepair,
        beforeText: st.content,
        afterText: next,
        prevCaret: tx.prevCaret ?? st.caret,
        nextCaret: tx.nextCaret ?? st.caret,
      };
      const autoLines = tx.autoCreatedAuxLine
        ? [...new Set([...st.autoCreatedAuxLines, tx.autoCreatedAuxLine])]
        : st.autoCreatedAuxLines;
      // Keep sparse lyricDrafts & lyricPronunciations voiceLine numbers aligned when a transaction inserts/deletes lines
      let nextMeta = st.meta;
      const hasLineMut = tx.ops.some((op) => op.kind === 'insert_line' || op.kind === 'delete_line');
      if (hasLineMut && st.meta.lyricDrafts?.length) {
        let shiftedDrafts = st.meta.lyricDrafts.map((d) => ({ ...d }));
        let draftsChanged = false;
        for (const op of tx.ops) {
          if (op.kind === 'insert_line') {
            shiftedDrafts = shiftedDrafts.map((d) => {
              if (d.voiceLine >= op.line) {
                draftsChanged = true;
                return { ...d, voiceLine: d.voiceLine + 1 };
              }
              return d;
            });
          } else if (op.kind === 'delete_line') {
            shiftedDrafts = shiftedDrafts
              .filter((d) => {
                if (d.voiceLine === op.line) {
                  draftsChanged = true;
                  return false;
                }
                return true;
              })
              .map((d) => {
                if (d.voiceLine > op.line) {
                  draftsChanged = true;
                  return { ...d, voiceLine: d.voiceLine - 1 };
                }
                return d;
              });
          }
        }
        if (draftsChanged) {
          nextMeta = { ...nextMeta, lyricDrafts: shiftedDrafts };
        }
      }
      if (hasLineMut && st.meta.lyricPronunciations?.length) {
        let shiftedPron = st.meta.lyricPronunciations.map((p) => ({ ...p }));
        let pronChanged = false;
        for (const op of tx.ops) {
          if (op.kind === 'insert_line') {
            shiftedPron = shiftedPron.map((p) => {
              if (p.voiceLine >= op.line) {
                pronChanged = true;
                return { ...p, voiceLine: p.voiceLine + 1 };
              }
              return p;
            });
          } else if (op.kind === 'delete_line') {
            shiftedPron = shiftedPron
              .filter((p) => {
                if (p.voiceLine === op.line) {
                  pronChanged = true;
                  return false;
                }
                return true;
              })
              .map((p) => {
                if (p.voiceLine > op.line) {
                  pronChanged = true;
                  return { ...p, voiceLine: p.voiceLine - 1 };
                }
                return p;
              });
          }
        }
        if (pronChanged) {
          nextMeta = { ...nextMeta, lyricPronunciations: shiftedPron };
        }
      }
      if (tx.nextDrafts && JSON.stringify(tx.nextDrafts) !== JSON.stringify(st.meta.lyricDrafts ?? []))
        nextMeta = { ...nextMeta, lyricDrafts: tx.nextDrafts };
      if (nextMeta !== st.meta) {
        if (nextMeta.lyricDrafts !== st.meta.lyricDrafts) {
          entry.beforeDrafts = st.meta.lyricDrafts ?? [];
          entry.afterDrafts = nextMeta.lyricDrafts ?? [];
        }
        if (nextMeta.lyricPronunciations !== st.meta.lyricPronunciations) {
          entry.beforePronunciations = st.meta.lyricPronunciations ?? [];
          entry.afterPronunciations = nextMeta.lyricPronunciations ?? [];
          audioEngine.setVocalConfig?.(
            nextMeta.vocalEngineByVoice ?? {},
            nextMeta.vocalSingerByVoice ?? {},
            nextMeta.lyricPronunciations ?? []
          );
        }
        persistMetaDebounced(st.filePath, nextMeta);
      }
      set({
        content: next,
        dirty: next !== st.savedContent,
        meta: nextMeta,
        undoStack: [...st.undoStack.slice(-199), entry],
        redoStack: [],
        caret: tx.nextCaret ?? st.caret,
        autoCreatedAuxLines: autoLines,
      });
      if (tx.toast) st.showToast(tx.toast, 'info');

      const seq = ++parseSeq;
      const gen = docGeneration;
      const targetPath = st.filePath;
      if (parseTimer !== null) {
        clearTimeout(parseTimer);
        parseTimer = null;
      }
      try {
        const ast = await api.parseAST(next, false);
        const cur = get();
        if (seq === parseSeq && docGeneration === gen && cur.filePath === targetPath && cur.content === next) {
          parsedContent = next;
          if (cur.autoSyncTimestamp) {
            const synced = syncTimestampRulers(next, ast, { insertMissing: false });
            if (synced.changed) {
              const undoStack = cur.undoStack.length
                ? [
                    ...cur.undoStack.slice(0, -1),
                    { ...cur.undoStack[cur.undoStack.length - 1], afterText: synced.text },
                  ]
                : cur.undoStack;
              parsedContent = synced.text;
              set({
                content: synced.text,
                dirty: synced.text !== cur.savedContent,
                undoStack,
                ast,
                parseError: '',
                parseLoading: false,
              });
              return ast;
            }
          }
          set({ ast, parseError: '', parseLoading: false });
        }
        return ast;
      } catch (e) {
        const cur = get();
        if (seq === parseSeq && docGeneration === gen && cur.filePath === targetPath && cur.content === next) {
          set({ parseError: e instanceof Error ? e.message : String(e), parseLoading: false });
        }
        return null;
      }
    },

    undo: () => {
      const st = get();
      if (!st.undoStack.length) return;
      editVersion++;
      const last = st.undoStack[st.undoStack.length - 1];
      const drafts = last.beforeDrafts;
      const prons = last.beforePronunciations;
      let meta = st.meta;
      if (drafts) meta = { ...meta, lyricDrafts: drafts };
      if (prons) {
        meta = { ...meta, lyricPronunciations: prons };
        audioEngine.setVocalConfig?.(meta.vocalEngineByVoice ?? {}, meta.vocalSingerByVoice ?? {}, prons);
      }
      if (meta !== st.meta) persistMetaDebounced(st.filePath, meta);
      set({
        meta,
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
      editVersion++;
      const next = st.redoStack[st.redoStack.length - 1];
      const drafts = next.afterDrafts;
      const prons = next.afterPronunciations;
      let meta = st.meta;
      if (drafts) meta = { ...meta, lyricDrafts: drafts };
      if (prons) {
        meta = { ...meta, lyricPronunciations: prons };
        audioEngine.setVocalConfig?.(meta.vocalEngineByVoice ?? {}, meta.vocalSingerByVoice ?? {}, prons);
      }
      if (meta !== st.meta) persistMetaDebounced(st.filePath, meta);
      set({
        meta,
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
    setSelection: (selection) => {
      const norm = selection ? normalizeSelections([selection]) : [];
      set({ selection: norm[norm.length - 1] ?? null, selections: norm });
    },
    setSelections: (rs, anchor) => {
      const norm = normalizeSelections(rs);
      set((s) => ({
        selections: norm,
        selection: norm[norm.length - 1] ?? null,
        selectionAnchor: anchor !== undefined ? anchor : s.selectionAnchor,
      }));
    },
    clearSelections: () => set({ selection: null, selections: [] }),
    setSelectionAnchor: (selectionAnchor) => set({ selectionAnchor }),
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
    setAudioKeepAliveDither: (v) => {
      saveBoolPref(AUDIO_KEEP_ALIVE_STORAGE_KEY, v);
      audioEngine.setOptions?.({ keepAliveDither: v });
      set({ audioKeepAliveDither: v });
    },
    toggleAudioKeepAliveDither: () => {
      const next = !get().audioKeepAliveDither;
      get().setAudioKeepAliveDither(next);
    },
    setMoveCursorOnStop: (v) => {
      saveBoolPref(MOVE_CURSOR_ON_STOP_STORAGE_KEY, v);
      set({ moveCursorOnStop: v });
    },
    toggleMoveCursorOnStop: () => {
      const next = !get().moveCursorOnStop;
      get().setMoveCursorOnStop(next);
    },
    setAutoSyncTimestamp: (v) => {
      saveBoolPref(AUTO_SYNC_TIMESTAMP_STORAGE_KEY, v);
      set({ autoSyncTimestamp: v });
    },
    toggleAutoSyncTimestamp: () => {
      const next = !get().autoSyncTimestamp;
      get().setAutoSyncTimestamp(next);
    },
    setGridKeys: (gridKeys) => {
      try { localStorage.setItem('tymp-grid-keys-v1', JSON.stringify(gridKeys)); } catch { /* unavailable */ }
      set({ gridKeys });
    },
    syncTimestampRulersNow: async () => {
      const st = get();
      if (!st.content || !st.ast) {
        st.showToast('当前未打开有效乐谱，无法对齐节拍指示', 'warn');
        return;
      }
      const synced = syncTimestampRulers(st.content, st.ast, { insertMissing: true });
      if (!synced.changed) {
        st.showToast('所有节拍指示 (#timestamp:) 已对齐最新小节与拍号', 'info');
        return;
      }
      // Shift sparse lyricDrafts voiceLine if manual command inserted missing #timestamp: rows above groups.
      let nextMeta = st.meta;
      let nextCaret = st.caret;
      if (synced.insertedAt1Based.length > 0) {
        let caretDelta = 0;
        for (const insLn of synced.insertedAt1Based) {
          if (st.caret.line >= insLn) caretDelta++;
        }
        if (caretDelta > 0) {
          nextCaret = { ...st.caret, line: st.caret.line + caretDelta };
        }
        if (st.meta.lyricDrafts?.length) {
          const shiftedDrafts = st.meta.lyricDrafts.map((d) => {
            let delta = 0;
            for (const insLn of synced.insertedAt1Based) {
              if (d.voiceLine >= insLn) delta++;
            }
            return delta > 0 ? { ...d, voiceLine: d.voiceLine + delta } : d;
          });
          nextMeta = { ...st.meta, lyricDrafts: shiftedDrafts };
          set({ meta: nextMeta });
          persistMetaDebounced(st.filePath, nextMeta);
        }
      }
      st.setContentRaw(synced.text, '补全/对齐节拍指示 (#timestamp:)', nextCaret);
      const parts: string[] = [];
      if (synced.updatedLines > 0) parts.push(`更新 ${synced.updatedLines} 行`);
      if (synced.insertedLines > 0) parts.push(`补充 ${synced.insertedLines} 行`);
      if (synced.maxMeasures > 0) parts.push(`覆盖 ${synced.maxMeasures} 小节`);
      get().showToast(`已对齐节拍指示（${parts.join('，')}，支持 Ctrl+Z 撤销）`, 'success');
    },
    setCascadeDeleteNoteAttachments: (v) => {
      saveCascadeDeletePref(v);
      set({ cascadeDeleteNoteAttachments: v });
    },
    toggleCascadeDeleteNoteAttachments: () => {
      const next = !get().cascadeDeleteNoteAttachments;
      saveCascadeDeletePref(next);
      set({ cascadeDeleteNoteAttachments: next });
    },
    setColWidth: (w) => set({ colWidth: Math.max(12, Math.min(34, w)) }),
    toggleTheme: () => {
      const st = get();
      const nextMode: ResolvedTheme = st.theme === 'dark' ? 'light' : 'dark';
      const nextSettings = {
        mode: nextMode,
        lightPreset: st.lightThemePreset,
        darkPreset: st.darkThemePreset,
      };
      const { resolved, presetId, preset } = resolveActiveTheme(nextSettings);
      applyThemeToDocument(resolved, presetId);
      saveThemeSettings(nextSettings, resolved);
      set({ theme: resolved, themeMode: nextMode, themePreset: presetId });
      get().showToast(`已切换至${resolved === 'light' ? '日间' : '夜间'}模式 · ${preset.name}`, 'info');
    },
    setThemeMode: (mode) => {
      const st = get();
      const nextSettings = {
        mode,
        lightPreset: st.lightThemePreset,
        darkPreset: st.darkThemePreset,
      };
      const { resolved, presetId } = resolveActiveTheme(nextSettings, getSystemColorScheme());
      applyThemeToDocument(resolved, presetId);
      saveThemeSettings(nextSettings, resolved);
      set({ theme: resolved, themeMode: mode, themePreset: presetId });
    },
    setThemePreset: (presetId) => {
      const st = get();
      const meta = getPresetMeta(presetId);
      const lightPreset: LightThemePreset = isLightPreset(meta.id) ? meta.id : st.lightThemePreset;
      const darkPreset: DarkThemePreset = !isLightPreset(meta.id) ? meta.id : st.darkThemePreset;
      // Preserve 'system' auto-follow when user customizes the preset matching the current resolved brightness.
      const nextMode: ThemeMode = st.themeMode === 'system' && meta.kind === st.theme ? 'system' : meta.kind;
      const nextSettings = { mode: nextMode, lightPreset, darkPreset };
      applyThemeToDocument(meta.kind, meta.id);
      saveThemeSettings(nextSettings, meta.kind);
      set({
        theme: meta.kind,
        themeMode: nextMode,
        themePreset: meta.id,
        lightThemePreset: lightPreset,
        darkThemePreset: darkPreset,
      });
    },
    syncSystemTheme: (systemScheme) => {
      const st = get();
      if (st.themeMode !== 'system') return;
      const nextSettings = {
        mode: 'system' as const,
        lightPreset: st.lightThemePreset,
        darkPreset: st.darkThemePreset,
      };
      const { resolved, presetId } = resolveActiveTheme(nextSettings, systemScheme);
      applyThemeToDocument(resolved, presetId);
      saveThemeSettings(nextSettings, resolved);
      set({ theme: resolved, themePreset: presetId });
    },
    setClipboardBundle: (clipboardBundle) => set({ clipboardBundle }),

    updateLyricDrafts: (lyricDrafts) => {
      const meta = { ...get().meta, lyricDrafts };
      set({ meta });
      persistMetaDebounced(get().filePath, meta);
    },

    setLyricEditSession: (lyricEditSession) =>
      set((s) => {
        const cur = s.lyricEditSession;
        if (cur === lyricEditSession) return s;
        if (cur && lyricEditSession && cur.kind === lyricEditSession.kind && cur.voiceLine === lyricEditSession.voiceLine) {
          return s;
        }
        return { lyricEditSession };
      }),
    toggleShowLyricRuby: () => set((s) => ({ showLyricRuby: !s.showLyricRuby })),
    setLyricPronunciation: (entry) => {
      const curList = get().meta.lyricPronunciations ?? [];
      const filtered = curList.filter(
        (x) => !(x.voiceLine === entry.voiceLine && x.slot === entry.slot)
      );
      const cleanRuby = (entry.ruby || '').trim();
      const next = cleanRuby ? [...filtered, { ...entry, ruby: cleanRuby }] : filtered;
      const meta = { ...get().meta, lyricPronunciations: next };
      audioEngine.setVocalConfig?.(meta.vocalEngineByVoice ?? {}, meta.vocalSingerByVoice ?? {}, next);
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

    updateVoiceVocalConfig: (voiceIdx, engine, singerId, lang) => {
      const key = String(voiceIdx);
      const prevEng = get().meta.vocalEngineByVoice ?? {};
      const prevSng = get().meta.vocalSingerByVoice ?? {};
      const prevLang = get().meta.vocalLangByVoice ?? {};
      const nextEng = { ...prevEng, [key]: engine };
      const nextSng = singerId ? { ...prevSng, [key]: singerId } : prevSng;
      const nextLang = lang ? { ...prevLang, [key]: lang } : prevLang;
      const meta = {
        ...get().meta,
        vocalEngineByVoice: nextEng,
        vocalSingerByVoice: nextSng,
        vocalLangByVoice: nextLang,
      };
      audioEngine.setVocalConfig?.(nextEng, nextSng, undefined, nextLang, meta.vocalExpression);
      set({ meta });
      persistMetaDebounced(get().filePath, meta);
    },

    updateVocalExpression: (patch) => {
      const prev = get().meta.vocalExpression ?? {};
      const nextExpr: SvsExpressionParams = { ...prev, ...patch };
      const meta = { ...get().meta, vocalExpression: nextExpr };
      audioEngine.setVocalConfig?.(
        meta.vocalEngineByVoice ?? {},
        meta.vocalSingerByVoice ?? {},
        undefined,
        meta.vocalLangByVoice ?? {},
        nextExpr
      );
      set({ meta });
      persistMetaDebounced(get().filePath, meta);
    },

    updateAudioExtras: (opts) => {
      const patchMeta: Partial<ProjectMeta> = {};
      if (opts.reverbPreset !== undefined) patchMeta.reverbPreset = opts.reverbPreset;
      if (opts.chordAccompMode !== undefined) patchMeta.chordAccompMode = opts.chordAccompMode;
      const nextMeta = Object.keys(patchMeta).length > 0 ? { ...get().meta, ...patchMeta } : get().meta;
      audioEngine.setMixExtras?.(opts);
      set((s) => ({
        meta: nextMeta,
        countIn: opts.countIn !== undefined ? opts.countIn : s.countIn,
      }));
      if (Object.keys(patchMeta).length > 0) {
        persistMetaDebounced(get().filePath, nextMeta);
      }
    },

    toggleCantoneseToneLint: () => set((s) => ({ cantoneseToneLint: !s.cantoneseToneLint })),
    toggleVirtualPiano: () => set((s) => ({ showVirtualPiano: !s.showVirtualPiano })),
    setFindBarMode: (findBarMode) => set({ findBarMode }),

    setLeftTab: (leftTab) => set({ leftTab, showLeft: true }),
    toggleLeft: () => set((s) => ({ showLeft: !s.showLeft })),
    setBottomTab: (bottomTab) => set((s) => ({ bottomTab: s.bottomTab === bottomTab ? null : bottomTab })),
    setRightTab: (rightTab) => set((s) => ({ rightTab: s.rightTab === rightTab ? null : rightTab })),
    setModal: (modal) =>
      set((s) => ({
        modal,
        gridFocusNonce: modal === null ? s.gridFocusNonce + 1 : s.gridFocusNonce,
      })),
    openArrangingTools: (tab = 'stems') =>
      set({
        modal: 'arranging-tools',
        arrangingToolsTab: tab,
      }),

    setAppUpdatePrefs: (patch) => {
      const next = saveUpdatePrefs(patch);
      set({ appUpdatePrefs: next });
    },

    skipAppUpdateVersion: (version) => {
      const next = saveUpdatePrefs({ skippedVersion: version.trim() || null });
      set({ appUpdatePrefs: next });
    },

    setAppUpdateDownload: (patch) => {
      set((s) => ({ appUpdateDownload: { ...s.appUpdateDownload, ...patch } }));
    },

    resetAppUpdateDownload: () => {
      set({ appUpdateDownload: { ...INITIAL_APP_UPDATE_DOWNLOAD } });
    },

    applyNativeDownloadSnapshot: (snap) => {
      const prev = get().appUpdateDownload;
      const next: AppUpdateDownloadState = {
        ...prev,
        active: Boolean(snap.active),
        platform: 'android',
        mode: snap.mode || prev.mode,
        phase: snap.phase || 'idle',
        downloaded: snap.downloaded ?? 0,
        total: snap.total ?? -1,
        percent: snap.percent ?? 0,
        version: snap.version || prev.version,
        fileName: snap.fileName || prev.fileName,
        bytes: snap.bytes ?? 0,
        bytesSaved: snap.bytesSaved ?? prev.bytesSaved,
        usedFallbackFull: Boolean(snap.usedFallbackFull),
        fallbackNote: snap.fallbackNote || '',
        sha256: snap.sha256 || '',
        sha256Verified: Boolean(snap.sha256Verified),
        readyKind: snap.readyKind || '',
        readyDesktopFile: null,
        autoLaunchOnReady: Boolean(snap.autoLaunchOnReady),
        error: snap.error || '',
      };
      set({ appUpdateDownload: next });
    },

    syncAppUpdateDownloadStatus: async () => {
      if (isDesktopUpdateSupported()) {
        const st = await desktopGetUpdateStatus();
        if (!st) return;
        if (st.downloading) {
          set((s) => ({
            appUpdateDownload: {
              ...s.appUpdateDownload,
              active: true,
              platform: 'desktop',
              mode: 'desktop',
              phase: st.progress.phase || 'downloading',
              downloaded: st.progress.downloaded ?? 0,
              total: st.progress.total ?? -1,
              percent: st.progress.percent ?? 0,
              fileName: st.progress.fileName || s.appUpdateDownload.fileName,
              version: st.progress.version || s.appUpdateDownload.version,
              resumed: Boolean(st.progress.resumed),
              error: '',
            },
          }));
        } else if (st.readyFile) {
          set((s) => ({
            appUpdateDownload: {
              ...s.appUpdateDownload,
              active: false,
              platform: 'desktop',
              mode: 'desktop',
              phase: 'ready',
              downloaded: st.readyFile!.bytes,
              total: st.readyFile!.bytes,
              percent: 100,
              version: st.readyFile!.version || s.appUpdateDownload.version,
              fileName: st.readyFile!.fileName,
              bytes: st.readyFile!.bytes,
              sha256: st.readyFile!.sha256,
              sha256Verified: st.readyFile!.sha256Verified,
              readyKind: st.readyFile!.kind,
              readyDesktopFile: st.readyFile!,
              error: '',
            },
          }));
        }
        return;
      }
      const nativeSt = await nativeGetUpdateDownloadStatus();
      if (nativeSt && (nativeSt.active || nativeSt.phase !== 'idle')) {
        get().applyNativeDownloadSnapshot(nativeSt);
      }
    },

    cancelAppUpdateDownload: async () => {
      if (isDesktopUpdateSupported()) {
        await desktopCancelUpdateDownload();
      } else {
        await nativeCancelApkDownload();
      }
      set({
        appUpdateDownload: {
          ...INITIAL_APP_UPDATE_DOWNLOAD,
          phase: 'cancelled',
        },
      });
    },

    checkAppUpdate: async (opts) => {
      const manual = Boolean(opts?.manual);
      const openModalOnUpdate = opts?.openModalOnUpdate !== false;
      if (get().appUpdateChecking) return get().appUpdateResult;
      set({ appUpdateChecking: true });
      try {
        const sysVer = isWailsDesktop() ? get().system?.version : undefined;
        const res = await checkForAppUpdate({
          policy: get().appUpdatePrefs.sourcePolicy,
          currentVersion: sysVer && sysVer.trim() ? sysVer.trim() : undefined,
          recordTimestamp: true,
        });
        const updatedPrefs = loadUpdatePrefs();
        set({
          appUpdateResult: res,
          appUpdateChecking: false,
          appUpdatePrefs: updatedPrefs,
        });
        if (res.status === 'update-available') {
          const isSkipped = Boolean(
            !manual &&
              updatedPrefs.skippedVersion &&
              res.latestVersion &&
              updatedPrefs.skippedVersion === res.latestVersion
          );
          if (openModalOnUpdate && !isSkipped && get().modal === null) {
            set({ modal: 'app-update' });
          }
        } else if (manual && res.status === 'up-to-date') {
          get().showToast(`当前已是最新版本 v${res.currentVersion}`, 'success');
        }
        return res;
      } catch (e) {
        set({ appUpdateChecking: false });
        if (manual) {
          get().showToast(`更新检测失败：${e instanceof Error ? e.message : String(e)}`, 'danger');
        }
        return null;
      }
    },

    // Transport
    togglePlay: (fromCol) => {
      const st = get();
      if (st.playing) {
        const keepPos = st.moveCursorOnStop;
        const stopped = audioEngine.stop(true, keepPos);
        if (keepPos) {
          const col = Math.max(0, Math.floor(stopped.col));
          set((s) => ({
            playing: false,
            playCol: col,
            playSec: stopped.sec,
            caret: { ...s.caret, col },
            selection: null,
            selections: [],
            selectionAnchor: null,
          }));
        } else {
          set({ playing: false });
        }
        return;
      }
      if (!st.ast) return;
      audioEngine.setMixer(st.meta.mixer ?? {});
      audioEngine.setOptions({
        tempoScale: st.tempoScale,
        loopEnabled: st.loopEnabled,
        loopRange: st.loopRange,
        metronome: st.metronome,
        keepAliveDither: st.audioKeepAliveDither,
      });
      const start = fromCol !== undefined ? fromCol : st.playCol > 0 ? st.playCol : st.caret.col;
      const caretVoice = st.ast.voices.find((v) => v.line === st.caret.line);
      const caretGroup = st.ast.groups.find((g) => st.caret.line >= g.headLine && st.caret.line <= g.tailLine);
      const workIdx = caretVoice?.workIdx ?? caretGroup?.work ?? 0;
      set({ playing: true, playCol: start, abSource: 'A' });
      audioEngine.play(
        st.ast,
        start,
        (col, sec, playing) => {
          set({ playCol: col, playSec: sec, playing });
        },
        workIdx
      );
    },
    stopPlay: () => {
      const st = get();
      if (st.playing && st.moveCursorOnStop) {
        const stopped = audioEngine.stop(true, true);
        const col = Math.max(0, Math.floor(stopped.col));
        set((s) => ({
          playing: false,
          playCol: col,
          playSec: stopped.sec,
          caret: { ...s.caret, col },
          selection: null,
          selections: [],
          selectionAnchor: null,
        }));
        return;
      }
      audioEngine.stop(false, false);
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
    setAiSource: async (source, opts) => {
      if (!isWailsDesktop()) return;
      const st = get();
      if (st.activeTurnId) {
        st.showToast('当前有正在执行的 AI 回合，请先等待完成或终止后再切换本地/云端 agy', 'warn');
        return;
      }
      const explicit = opts?.explicit !== false;
      if (explicit && typeof localStorage !== 'undefined') {
        try {
          localStorage.setItem(AI_SOURCE_STORAGE_KEY, source);
        } catch {
          // ignore
        }
      }
      modelsReqSeq++;
      const nextModel = loadSavedAiModel(source);
      const baseSessions = st.aiSessions.length > 0
        ? st.aiSessions
        : hydrateSessionsFromMeta(st.meta, st.aiSource).sessions;
      let nextLocalId = st.activeLocalAiSessionId;
      let nextCloudId = st.activeCloudAiSessionId;
      let nextSessions = [...baseSessions];
      let targetSessId = source === 'cloud' ? nextCloudId : nextLocalId;
      if (!targetSessId || !nextSessions.some((x) => x.id === targetSessId && x.source === source)) {
        const existing = nextSessions.find((x) => x.source === source);
        if (existing) {
          targetSessId = existing.id;
        } else {
          const fresh = createEmptySession(source);
          if (source === 'cloud' && st.meta.cloudConversationId && !nextSessions.some((x) => x.source === 'cloud')) {
            fresh.conversationId = st.meta.cloudConversationId;
            fresh.title = '历史云端会话 (已迁移)';
          } else if (source === 'local' && st.meta.conversationId && !nextSessions.some((x) => x.source === 'local')) {
            fresh.conversationId = st.meta.conversationId;
            fresh.title = '历史会话 (已迁移)';
          }
          nextSessions = [fresh, ...nextSessions];
          targetSessId = fresh.id;
        }
      }
      if (source === 'cloud') nextCloudId = targetSessId;
      else nextLocalId = targetSessId;
      const targetSess = nextSessions.find((x) => x.id === targetSessId)!;
      const nextMeta = applySessionsToMeta(st.meta, nextSessions, nextLocalId, nextCloudId);

      const nextState: Partial<StudioState> = {
        aiSource: source,
        aiSourceExplicit: explicit ? true : st.aiSourceExplicit,
        aiModel: nextModel,
        aiModels: source === 'local' ? (st.system?.ai.models ?? []) : (st.cloudAiStatus?.status.models ?? []),
        aiDefaultModel: source === 'local' ? (st.system?.ai.defaultModel ?? '') : (st.cloudAiStatus?.status.defaultModel ?? ''),
        aiLastUsedModel: source === 'local' ? (st.system?.ai.lastUsedModel ?? '') : (st.cloudAiStatus?.status.lastUsedModel ?? ''),
        aiModelsLoading: false,
        aiModelsError: '',
        aiSessions: nextSessions,
        activeAiSessionId: targetSess.id,
        activeLocalAiSessionId: nextLocalId,
        activeCloudAiSessionId: nextCloudId,
        messages: targetSess.messages,
        aiArtifacts: collectSessionArtifacts(targetSess),
        meta: nextMeta,
      };
      if (source === 'cloud') {
        const cloudCanFull = Boolean(st.cloudAiStatus?.allowAiFullAccess && st.desktopCloudStatus?.role !== 'user');
        if (st.permissionMode === 'host-unrestricted' && !cloudCanFull) {
          nextState.permissionMode = 'patch-review';
        }
        if (st.sv2AutoPush) {
          nextState.sv2AutoPush = false;
        }
      }
      set(nextState);

      if (source === 'cloud') {
        await get().refreshCloudAiStatus(false);
        const cur = get();
        if (cur.aiSource === 'cloud' && cur.desktopCloudStatus?.connected) {
          void desktopCloud.aiStream(true).catch(() => {});
          if (cur.cloudAiStatus?.aiAccess && cur.cloudAiStatus?.status.hasAgy) {
            void cur.loadAiModels(false);
          }
        }
      } else {
        void desktopCloud.aiStream(false).catch(() => {});
        const cur = get();
        if (cur.aiSource === 'local' && cur.system?.ai.hasAgy) {
          void cur.loadAiModels(false);
        }
      }
    },

    setDesktopCloudStatus: (st) => {
      const prev = get().desktopCloudStatus;
      set({ desktopCloudStatus: st });
      if (!isWailsDesktop()) return;

      const cur = get();
      if (!st || !st.connected) {
        set({
          cloudAiStatus: st
            ? {
                connected: false,
                serverUrl: st.serverUrl,
                aiAccess: false,
                aiInviteConfigured: st.aiInviteConfigured,
                allowAiFullAccess: false,
                elevated: false,
                status: { hasAgy: false, agyPath: '', allowAiFullAccess: false },
                error: st.sessionExpired ? '云端登录已过期，请重新登录' : undefined,
              }
            : null,
          ...(cur.aiSource === 'cloud'
            ? { aiModels: [], aiDefaultModel: '', aiLastUsedModel: '', aiModelsError: '' }
            : {}),
        });
        return;
      }

      // Auto-switch to cloud agy when user hasn't picked an explicit preference,
      // local agy is not installed, and the cloud account has AI access.
      if (
        !cur.aiSourceExplicit &&
        cur.aiSource === 'local' &&
        !cur.activeTurnId &&
        cur.system &&
        !cur.system.ai.hasAgy &&
        st.connected &&
        st.aiAccess
      ) {
        void cur.setAiSource('cloud', { explicit: false });
        return;
      }

      const authChanged =
        !prev ||
        prev.connected !== st.connected ||
        prev.username !== st.username ||
        prev.serverUrl !== st.serverUrl ||
        prev.aiAccess !== st.aiAccess;
      if (cur.aiSource === 'cloud' && authChanged) {
        void cur.refreshCloudAiStatus(false).then(() => {
          const after = get();
          if (after.aiSource === 'cloud' && after.desktopCloudStatus?.connected) {
            void desktopCloud.aiStream(true).catch(() => {});
            if (after.cloudAiStatus?.aiAccess && after.cloudAiStatus?.status.hasAgy) {
              void after.loadAiModels(true);
            }
          }
        });
      }
    },

    refreshCloudAiStatus: async (refresh = false) => {
      if (!isWailsDesktop()) return;
      set({ cloudAiLoading: true });
      try {
        const res = await desktopCloud.aiStatus(refresh);
        set((s) => {
          const isCloud = s.aiSource === 'cloud';
          const nextPerm =
            isCloud &&
            s.permissionMode === 'host-unrestricted' &&
            (!res.allowAiFullAccess || res.role === 'user')
              ? 'patch-review'
              : s.permissionMode;
          return {
            cloudAiStatus: res,
            cloudAiLoading: false,
            permissionMode: nextPerm,
            ...(isCloud
              ? {
                  aiDefaultModel: res.status?.defaultModel ?? s.aiDefaultModel,
                  aiLastUsedModel: res.status?.lastUsedModel || s.aiLastUsedModel,
                }
              : {}),
          };
        });
      } catch (e) {
        set({
          cloudAiLoading: false,
          cloudAiStatus: {
            connected: Boolean(get().desktopCloudStatus?.connected),
            serverUrl: get().desktopCloudStatus?.serverUrl,
            username: get().desktopCloudStatus?.username,
            role: get().desktopCloudStatus?.role,
            aiAccess: Boolean(get().desktopCloudStatus?.aiAccess),
            aiInviteConfigured: Boolean(get().desktopCloudStatus?.aiInviteConfigured),
            allowAiFullAccess: false,
            elevated: false,
            status: { hasAgy: false, agyPath: '', allowAiFullAccess: false },
            error: e instanceof Error ? e.message : String(e),
          },
        });
      }
    },

    redeemDesktopCloudInvite: async (inviteCode) => {
      const code = inviteCode.trim();
      if (!code) {
        get().showToast('请输入云端 AI 邀请码', 'warn');
        return false;
      }
      const st = await desktopCloud.redeemInvite(code);
      get().setDesktopCloudStatus(st);
      await get().refreshCloudAiStatus(true);
      const after = get();
      if (after.aiSource === 'cloud' && after.cloudAiStatus?.status.hasAgy && after.cloudAiStatus.aiAccess) {
        void after.loadAiModels(true);
      }
      get().showToast('邀请码验证成功，已为云端账号永久解锁 AI 辅助编曲', 'success');
      return true;
    },

    setPermissionMode: (m) => {
      const st = get();
      const useDesktopCloud = isWailsDesktop() && st.aiSource === 'cloud';
      if (m === 'host-unrestricted') {
        if (useDesktopCloud) {
          if (st.desktopCloudStatus?.role === 'user') {
            st.showToast('普通云端账号不可使用全权限模式（仅云端管理员可用）', 'danger');
            return;
          }
          if (!st.cloudAiStatus?.allowAiFullAccess) {
            st.showToast('云端服务端未启用 --allow-ai-full-access，无法开启全权限模式', 'danger');
            return;
          }
          if (!st.cloudAiStatus.elevated) {
            set({ modal: 'elevate' });
            return;
          }
        } else {
          if (!st.system?.allowAiFullAccess) {
            st.showToast('服务端未启用 --allow-ai-full-access，无法开启全权限模式', 'danger');
            return;
          }
          if (st.auth?.authEnabled && !st.auth.elevated) {
            set({ modal: 'elevate' });
            return;
          }
        }
      }
      set({ permissionMode: m });
    },
    setAiModel: (aiModel) => {
      const clean = LEGACY_FAKE_AI_MODELS.has(aiModel.trim()) ? '' : aiModel.trim();
      const key = modelStorageKey(isWailsDesktop() ? get().aiSource : 'local');
      if (typeof localStorage !== 'undefined') {
        try {
          if (clean) localStorage.setItem(key, clean);
          else localStorage.removeItem(key);
        } catch {
          // ignore storage quota errors
        }
      }
      set({ aiModel: clean });
    },
    loadAiModels: async (refresh = false) => {
      const st = get();
      const useDesktopCloud = isWailsDesktop() && st.aiSource === 'cloud';
      const targetSource: AiSource = useDesktopCloud ? 'cloud' : 'local';
      if (st.aiModelsLoading && !refresh) return;
      if (useDesktopCloud) {
        if (!st.desktopCloudStatus?.connected || st.desktopCloudStatus.aiAccess === false) return;
      } else {
        if (!isWailsDesktop() && st.auth?.authEnabled && st.auth.aiAccess === false) return;
        if (!st.system?.ai.hasAgy) return;
      }
      if (!refresh && st.aiModels.length > 0) return;
      const reqSeq = ++modelsReqSeq;
      set({ aiModelsLoading: true, aiModelsError: '' });
      try {
        const res = useDesktopCloud
          ? await desktopCloud.aiModels(refresh)
          : await api.aiModels(refresh);
        if (reqSeq !== modelsReqSeq) return;
        if (isWailsDesktop() && get().aiSource !== targetSource) return;
        set((s) => ({
          aiModels: Array.isArray(res.models) ? res.models : s.aiModels,
          aiDefaultModel: res.defaultModel ?? s.aiDefaultModel,
          aiLastUsedModel: res.lastUsedModel || s.aiLastUsedModel,
          aiModelsError: res.error || '',
          aiModelsLoading: false,
        }));
      } catch (e) {
        if (reqSeq !== modelsReqSeq) return;
        set({
          aiModelsError: e instanceof Error ? e.message : String(e),
          aiModelsLoading: false,
        });
      }
    },
    setAiEffort: (aiEffort) => set({ aiEffort }),
    setSv2AutoPush: (sv2AutoPush) => set({ sv2AutoPush }),

    createNewAiSession: () => {
      const st = get();
      if (!st.filePath) {
        st.showToast('请先打开一个 .tymp 乐谱文件', 'warn');
        return;
      }
      const activeSource: AiSource = isWailsDesktop() ? st.aiSource : 'local';
      const cur = st.aiSessions.find((x) => x.id === st.activeAiSessionId);
      if (cur && cur.source === activeSource && cur.messages.length === 0 && !cur.conversationId) {
        st.showToast('当前已是空白新会话，可直接输入编曲指令', 'info');
        return;
      }
      const fresh = createEmptySession(activeSource);
      const nextSessions = [fresh, ...st.aiSessions];
      const nextLocalId = activeSource === 'local' ? fresh.id : st.activeLocalAiSessionId;
      const nextCloudId = activeSource === 'cloud' ? fresh.id : st.activeCloudAiSessionId;
      const nextMeta = applySessionsToMeta(st.meta, nextSessions, nextLocalId, nextCloudId);
      set({
        aiSessions: nextSessions,
        activeAiSessionId: fresh.id,
        activeLocalAiSessionId: nextLocalId,
        activeCloudAiSessionId: nextCloudId,
        messages: [],
        aiArtifacts: [],
        proposals: [],
        turns: [],
        activeDiffProposalId: null,
        activeDiffTurnId: null,
        meta: nextMeta,
      });
      persistMetaImmediate(st.filePath, nextMeta);
      st.showToast('已新建空白 AI 会话（全新上下文）', 'info');
    },

    switchAiSession: async (sessionId) => {
      const st = get();
      const target = st.aiSessions.find((x) => x.id === sessionId);
      if (!target) return;
      if (isWailsDesktop() && target.source !== st.aiSource) {
        if (st.activeTurnId) {
          st.showToast('当前有正在执行的 AI 回合，暂无法跨本机/云端来源切换会话', 'warn');
          return;
        }
        await get().setAiSource(target.source, { explicit: true });
      }
      const cur = get();
      const chosen = cur.aiSessions.find((x) => x.id === sessionId);
      if (!chosen) return;
      const nextLocalId = chosen.source === 'local' ? chosen.id : cur.activeLocalAiSessionId;
      const nextCloudId = chosen.source === 'cloud' ? chosen.id : cur.activeCloudAiSessionId;
      const nextMeta = applySessionsToMeta(cur.meta, cur.aiSessions, nextLocalId, nextCloudId);
      set({
        activeAiSessionId: chosen.id,
        activeLocalAiSessionId: nextLocalId,
        activeCloudAiSessionId: nextCloudId,
        messages: chosen.messages,
        aiArtifacts: collectSessionArtifacts(chosen),
        activeDiffProposalId: null,
        activeDiffTurnId: null,
        meta: nextMeta,
      });
      persistMetaImmediate(cur.filePath, nextMeta);
    },

    clearCurrentAiSession: () => {
      const st = get();
      if (!st.activeAiSessionId) {
        set({ messages: [], aiArtifacts: [], proposals: [], turns: [] });
        return;
      }
      if (st.activeTurnId && st.activeTurnSessionId === st.activeAiSessionId) {
        st.showToast('当前会话有正在运行的 AI 回合，请先点击「终止 AI」后再清空', 'warn');
        return;
      }
      const nextSessions = clearSessionById(st.aiSessions, st.activeAiSessionId);
      const nextMeta = applySessionsToMeta(
        st.meta,
        nextSessions,
        st.activeLocalAiSessionId,
        st.activeCloudAiSessionId
      );
      set({
        aiSessions: nextSessions,
        messages: [],
        aiArtifacts: [],
        proposals: [],
        turns: [],
        activeDiffProposalId: null,
        activeDiffTurnId: null,
        meta: nextMeta,
      });
      persistMetaImmediate(st.filePath, nextMeta);
      st.showToast('已清空当前 AI 会话（下次发送将开启全新上下文）', 'info');
    },

    renameAiSession: (sessionId, title) => {
      const st = get();
      const nextSessions = renameSessionById(st.aiSessions, sessionId, title);
      const nextMeta = applySessionsToMeta(
        st.meta,
        nextSessions,
        st.activeLocalAiSessionId,
        st.activeCloudAiSessionId
      );
      set({ aiSessions: nextSessions, meta: nextMeta });
      persistMetaImmediate(st.filePath, nextMeta);
    },

    deleteAiSession: (sessionId) => {
      const st = get();
      if (st.activeTurnId && st.activeTurnSessionId === sessionId) {
        st.showToast('该会话正在执行 AI 回合，请先终止后再删除', 'warn');
        return;
      }
      const activeSource: AiSource = isWailsDesktop() ? st.aiSource : 'local';
      const res = deleteSessionById(
        st.aiSessions,
        sessionId,
        activeSource,
        st.activeLocalAiSessionId,
        st.activeCloudAiSessionId
      );
      const nextMeta = applySessionsToMeta(st.meta, res.sessions, res.activeLocalId, res.activeCloudId);
      set({
        aiSessions: res.sessions,
        activeAiSessionId: res.activeSession.id,
        activeLocalAiSessionId: res.activeLocalId,
        activeCloudAiSessionId: res.activeCloudId,
        messages: res.activeSession.messages,
        aiArtifacts: collectSessionArtifacts(res.activeSession),
        activeDiffProposalId: null,
        activeDiffTurnId: null,
        meta: nextMeta,
      });
      persistMetaImmediate(st.filePath, nextMeta);
      st.showToast('已删除该条 AI 会话记录', 'info');
    },

    clearAllAiSessions: (scope = 'all') => {
      const st = get();
      if (st.activeTurnId) {
        const activeRunningSource = st.activeTurnSource ?? 'local';
        if (scope === 'all' || scope === activeRunningSource) {
          st.showToast('当前有正在运行的 AI 回合，请先终止后再清空全部历史', 'warn');
          return;
        }
      }
      const activeSource: AiSource = isWailsDesktop() ? st.aiSource : 'local';
      const res = clearAllSessionsForScope(
        st.aiSessions,
        scope,
        activeSource,
        st.activeLocalAiSessionId,
        st.activeCloudAiSessionId
      );
      const nextMeta = applySessionsToMeta(st.meta, res.sessions, res.activeLocalId, res.activeCloudId);
      set({
        aiSessions: res.sessions,
        activeAiSessionId: res.activeSession.id,
        activeLocalAiSessionId: res.activeLocalId,
        activeCloudAiSessionId: res.activeCloudId,
        messages: res.activeSession.messages,
        aiArtifacts: [],
        proposals: [],
        turns: [],
        activeDiffProposalId: null,
        activeDiffTurnId: null,
        meta: nextMeta,
      });
      persistMetaImmediate(st.filePath, nextMeta);
      st.showToast(
        scope === 'all'
          ? '已清空当前乐谱的全部 AI 会话历史'
          : `已清空当前乐谱的${scope === 'cloud' ? '云端' : '本机'} AI 会话历史`,
        'info'
      );
    },

    setByokEnabled: (byokEnabled) => set((s) => ({ byokEnabled, byokRevision: s.byokRevision + 1 })),

    sendAiPrompt: async (prompt, selectionNote) => {
      const st = get();
      if (!prompt.trim()) return;
      const byokCfg = loadByokLocalConfig();
      const useByok = st.byokEnabled && byokCfg.enabled;
      const useDesktopCloud = !useByok && isWailsDesktop() && st.aiSource === 'cloud';
      const activeSource: AiSource = useDesktopCloud ? 'cloud' : 'local';

      if (!useByok) {
        if (useDesktopCloud) {
          if (!st.desktopCloudStatus?.connected) {
            st.showToast('使用云端 agy 前请先登录云端账号', 'warn');
            return;
          }
          if (st.desktopCloudStatus.aiAccess === false || st.cloudAiStatus?.aiAccess === false) {
            st.showToast('云端 AI 辅助编曲需先输入邀请码解锁', 'warn');
            return;
          }
          if (st.cloudAiStatus && !st.cloudAiStatus.status.hasAgy) {
            st.showToast('云端服务器未检测到可用的 agy CLI', 'warn');
            return;
          }
        } else if (isWailsDesktop()) {
          if (!st.system?.ai.hasAgy) {
            st.showToast('未检测到本机 agy CLI，可安装本机 agy、切换「云端 agy」或启用「自带 Key (BYOK)」', 'warn');
            return;
          }
        } else {
          if (st.auth?.authEnabled && st.auth.aiAccess === false) {
            st.showToast('AI 辅助编曲需先输入邀请码解锁，或点击「自带 Key」直连自有模型', 'warn');
            return;
          }
        }
      }

      if (!st.filePath) {
        st.showToast('请先打开一个 .tymp 乐谱文件', 'warn');
        return;
      }

      const nowIso = new Date().toISOString();
      let curSessions = st.aiSessions;
      let curLocalId = st.activeLocalAiSessionId;
      let curCloudId = st.activeCloudAiSessionId;
      let targetSessionId = st.activeAiSessionId;
      let targetSession = curSessions.find((x) => x.id === targetSessionId && x.source === activeSource);
      if (!targetSession) {
        const hyd = hydrateSessionsFromMeta(st.meta, activeSource, nowIso);
        curSessions = hyd.sessions;
        curLocalId = hyd.activeLocalId;
        curCloudId = hyd.activeCloudId;
        targetSession = hyd.activeSession;
        targetSessionId = targetSession.id;
      }
      const targetFilePath = st.filePath;
      const runPermission = st.permissionMode;
      const sendConversationId =
        targetSession.conversationId ||
        (curSessions.length <= 1
          ? (useDesktopCloud ? st.meta.cloudConversationId : st.meta.conversationId)
          : undefined);

      const userMsg: ChatMessage = {
        id: 'u-' + Date.now(),
        role: 'user',
        aiSource: isWailsDesktop() ? activeSource : undefined,
        permission: runPermission,
        text: prompt,
        thoughts: [],
        tools: [],
        timestamp: nowIso,
      };
      const nextSessionsWithUser = updateSessionById(curSessions, targetSessionId!, (sess) => {
        const shouldAutoTitle =
          sess.messages.length === 0 &&
          (!sess.title || sess.title === DEFAULT_SESSION_TITLE || sess.title.includes('(已迁移)'));
        return {
          ...sess,
          title: shouldAutoTitle ? deriveSessionTitle(prompt) : sess.title,
          updatedAt: nowIso,
          messages: [...sess.messages, userMsg],
        };
      });
      const activeAfterUser = nextSessionsWithUser.find((x) => x.id === targetSessionId)!;
      const metaAfterUser = applySessionsToMeta(st.meta, nextSessionsWithUser, curLocalId, curCloudId);
      set({
        aiSessions: nextSessionsWithUser,
        activeAiSessionId: targetSessionId,
        activeLocalAiSessionId: curLocalId,
        activeCloudAiSessionId: curCloudId,
        messages: activeAfterUser.messages,
        meta: metaAfterUser,
        rightTab: 'ai',
      });
      persistMetaDebounced(targetFilePath, metaAfterUser);

      const sendTag = { filePath: targetFilePath, sessionId: targetSessionId!, source: activeSource };
      pendingAiSend = sendTag;
      if (useByok) {
        const reqGen = docGeneration;
        const turnId = `byok-turn-${Date.now()}`;
        const aiMsgId = `a-byok-${Date.now()}`;
        const ac = new AbortController();
        if (byokAbortController) {
          try { byokAbortController.abort(); } catch { /* ignore */ }
        }
        byokAbortController = ac;
        const pendingAiMsg: ChatMessage = {
          id: aiMsgId,
          role: 'ai',
          turnId,
          requestedModel: byokCfg.model,
          text: '',
          thoughts: [],
          tools: ['tymp_audit_score'],
          pending: true,
          timestamp: new Date().toISOString(),
        };
        const withPending = updateSessionById(get().aiSessions, targetSessionId!, (sess) => ({
          ...sess,
          updatedAt: new Date().toISOString(),
          messages: [...sess.messages, pendingAiMsg],
        }));
        set({
          activeTurnId: turnId,
          activeTurnSource: 'local',
          activeTurnSessionId: targetSessionId,
          activeTurnFilePath: targetFilePath,
          aiSessions: withPending,
          messages: withPending.find((x) => x.id === targetSessionId)?.messages ?? get().messages,
        });
        try {
          const hist = activeAfterUser.messages
            .slice(-7, -1)
            .filter((m) => !m.pending && m.text.trim())
            .map((m) => ({
              role: (m.role === 'ai' ? 'assistant' : 'user') as 'user' | 'assistant',
              content: m.text,
            }));
          const res = await runDirectByokTurn({
            cfg: byokCfg,
            filePath: targetFilePath,
            currentText: st.content,
            currentAst: st.ast,
            prompt,
            selectionNote,
            history: hist,
            signal: ac.signal,
          });
          if (byokAbortController === ac) byokAbortController = null;
          let metaToPersist: ProjectMeta | null = null;
          set((cur) => {
            const clearingTurn = cur.activeTurnId === turnId
              ? {
                  activeTurnId: null,
                  activeTurnSource: null,
                  activeTurnSessionId: null,
                  activeTurnFilePath: null,
                }
              : {};
            // Guard against cross-file corruption if user switched scores while BYOK request was in flight
            if (docGeneration !== reqGen || cur.filePath !== targetFilePath) {
              return clearingTurn;
            }
            const doneSessions = updateSessionById(cur.aiSessions, targetSessionId!, (sess) => ({
              ...sess,
              lastModel: res.model,
              updatedAt: new Date().toISOString(),
              messages: sess.messages.map((m) =>
                m.id === aiMsgId
                  ? {
                      ...m,
                      model: res.model,
                      text: res.replyText,
                      tools: res.proposal ? ['tymp_audit_score', 'tymp_propose_patch'] : ['tymp_audit_score'],
                      pending: false,
                    }
                  : m
              ),
            }));
            const metaDone = applySessionsToMeta(cur.meta, doneSessions, cur.activeLocalAiSessionId, cur.activeCloudAiSessionId);
            metaToPersist = metaDone;
            const viewingOwner = cur.activeAiSessionId === targetSessionId;
            return {
              ...clearingTurn,
              aiSessions: doneSessions,
              messages: viewingOwner
                ? (doneSessions.find((x) => x.id === targetSessionId)?.messages ?? cur.messages)
                : cur.messages,
              meta: metaDone,
              proposals: res.proposal ? [res.proposal, ...cur.proposals] : cur.proposals,
              activeDiffProposalId: res.proposal ? res.proposal.id : cur.activeDiffProposalId,
            };
          });
          if (metaToPersist) {
            persistMetaDebounced(targetFilePath, metaToPersist);
          }
        } catch (err) {
          if (byokAbortController === ac) byokAbortController = null;
          const aborted = ac.signal.aborted;
          const msg = aborted ? '已手动终止本次 BYOK AI 执行' : (err instanceof Error ? err.message : String(err));
          set((cur) => {
            const clearingTurn = cur.activeTurnId === turnId
              ? {
                  activeTurnId: null,
                  activeTurnSource: null,
                  activeTurnSessionId: null,
                  activeTurnFilePath: null,
                }
              : {};
            if (docGeneration !== reqGen || cur.filePath !== targetFilePath) {
              return clearingTurn;
            }
            const errSessions = updateSessionById(cur.aiSessions, targetSessionId!, (sess) => ({
              ...sess,
              messages: sess.messages.map((m) => (m.id === aiMsgId ? { ...m, error: msg, pending: false } : m)),
            }));
            const viewingOwner = cur.activeAiSessionId === targetSessionId;
            return {
              ...clearingTurn,
              aiSessions: errSessions,
              messages: viewingOwner
                ? (errSessions.find((x) => x.id === targetSessionId)?.messages ?? cur.messages)
                : cur.messages,
            };
          });
          if (!aborted) {
            get().showToast(`BYOK AI 调用失败: ${msg}`, 'danger');
          }
        } finally {
          if (pendingAiSend === sendTag) pendingAiSend = null;
        }
        return;
      }
      try {
        const effectiveModelForEffort = st.aiModel || st.aiDefaultModel || '';
        const chatPayload = {
          filePath: targetFilePath,
          currentText: st.content,
          prompt,
          conversationId: sendConversationId,
          model: st.aiModel,
          effort: modelHasEffortSuffix(effectiveModelForEffort) ? '' : st.aiEffort,
          permission: runPermission,
          sv2AutoPush: useDesktopCloud ? false : st.sv2AutoPush,
          selectionNote,
        };
        const res = useDesktopCloud
          ? await desktopCloud.aiChat(chatPayload)
          : await api.aiChat(chatPayload);
        const requestedModel = st.aiModel || undefined;
        set((s) => {
          const sessionsNow = s.aiSessions;
          const ownSess = sessionsNow.find((x) => x.id === targetSessionId);
          if (!ownSess) {
            return {};
          }
          const existingIdx = ownSess.messages.findIndex((m) => m.role === 'ai' && m.turnId === res.turnId);
          let nextMsgs: ChatMessage[];
          let stillRunning = true;
          if (existingIdx >= 0) {
            nextMsgs = [...ownSess.messages];
            const prev = nextMsgs[existingIdx];
            nextMsgs[existingIdx] = {
              ...prev,
              aiSource: prev.aiSource || (isWailsDesktop() ? activeSource : undefined),
              permission: prev.permission || runPermission,
              requestedModel: prev.requestedModel || requestedModel,
            };
            stillRunning = prev.pending !== false && !prev.error;
          } else {
            const aiMsg: ChatMessage = {
              id: 'a-' + res.turnId,
              role: 'ai',
              turnId: res.turnId,
              aiSource: isWailsDesktop() ? activeSource : undefined,
              permission: runPermission,
              requestedModel,
              text: '',
              thoughts: [],
              tools: [],
              pending: true,
              timestamp: new Date().toISOString(),
            };
            nextMsgs = [...ownSess.messages, aiMsg];
          }
          const nextSessions = updateSessionById(sessionsNow, targetSessionId!, (sess) => ({
            ...sess,
            updatedAt: new Date().toISOString(),
            messages: nextMsgs,
          }));
          const nextMeta = applySessionsToMeta(
            s.meta,
            nextSessions,
            s.activeLocalAiSessionId,
            s.activeCloudAiSessionId
          );
          if (s.filePath === targetFilePath) {
            persistMetaDebounced(targetFilePath, nextMeta);
          }
          const viewingOwner = s.activeAiSessionId === targetSessionId && s.filePath === targetFilePath;
          return {
            aiSessions: nextSessions,
            meta: s.filePath === targetFilePath ? nextMeta : s.meta,
            messages: viewingOwner ? nextMsgs : s.messages,
            activeTurnId: stillRunning ? res.turnId : s.activeTurnId,
            activeTurnSource: stillRunning ? activeSource : s.activeTurnSource,
            activeTurnSessionId: stillRunning ? targetSessionId : s.activeTurnSessionId,
            activeTurnFilePath: stillRunning ? targetFilePath : s.activeTurnFilePath,
          };
        });
      } catch (e) {
        const ae = e as ApiError;
        if (ae?.status === 403 && ae?.code === 'ai_invite_required') {
          if (useDesktopCloud) void get().refreshCloudAiStatus(true);
          else void get().refreshAuth();
        }
        const msg = e instanceof Error ? e.message : String(e);
        const errMsg: ChatMessage = {
          id: 'err-' + Date.now(),
          role: 'ai',
          aiSource: isWailsDesktop() ? activeSource : undefined,
          permission: runPermission,
          text: '',
          thoughts: [],
          tools: [],
          error: msg,
          pending: false,
          timestamp: new Date().toISOString(),
        };
        set((s) => {
          const nextSessions = updateSessionById(s.aiSessions, targetSessionId!, (sess) => ({
            ...sess,
            updatedAt: errMsg.timestamp,
            messages: [...sess.messages, errMsg],
          }));
          const own = nextSessions.find((x) => x.id === targetSessionId);
          const nextMeta = applySessionsToMeta(
            s.meta,
            nextSessions,
            s.activeLocalAiSessionId,
            s.activeCloudAiSessionId
          );
          if (s.filePath === targetFilePath) {
            persistMetaImmediate(targetFilePath, nextMeta);
          }
          const viewingOwner = s.activeAiSessionId === targetSessionId && s.filePath === targetFilePath;
          return {
            aiSessions: nextSessions,
            meta: s.filePath === targetFilePath ? nextMeta : s.meta,
            messages: viewingOwner && own ? own.messages : s.messages,
          };
        });
      } finally {
        if (pendingAiSend === sendTag) pendingAiSend = null;
      }
    },

    killAiTurn: async () => {
      const st = get();
      const tid = st.activeTurnId;
      if (!tid) return;
      if (tid.startsWith('byok-turn-')) {
        if (byokAbortController) {
          try { byokAbortController.abort(); } catch { /* ignore */ }
          byokAbortController = null;
        }
        const ownerSessId = st.activeTurnSessionId ?? st.activeAiSessionId;
        const ownerFile = st.activeTurnFilePath;
        const nowIso = new Date().toISOString();
        set((s) => {
          let nextSessions = s.aiSessions;
          let nextMessages = s.messages;
          let nextMeta = s.meta;
          if (
            (!ownerFile || ownerFile === s.filePath) &&
            ownerSessId &&
            s.aiSessions.some((x) => x.id === ownerSessId)
          ) {
            nextSessions = updateSessionById(s.aiSessions, ownerSessId, (sess) => ({
              ...sess,
              updatedAt: nowIso,
              messages: sess.messages.map((m) =>
                m.role === 'ai' && m.turnId === tid && m.pending
                  ? { ...m, pending: false, error: m.error || '已手动终止本次 BYOK AI 执行' }
                  : m
              ),
            }));
            const own = nextSessions.find((x) => x.id === ownerSessId);
            if (ownerSessId === s.activeAiSessionId && own) {
              nextMessages = own.messages;
            }
            nextMeta = applySessionsToMeta(
              s.meta,
              nextSessions,
              s.activeLocalAiSessionId,
              s.activeCloudAiSessionId
            );
            persistMetaImmediate(s.filePath, nextMeta);
          }
          return {
            aiSessions: nextSessions,
            messages: nextMessages,
            meta: nextMeta,
            activeTurnId: null,
            activeTurnSource: null,
            activeTurnSessionId: null,
            activeTurnFilePath: null,
          };
        });
        get().showToast('已终止本次 BYOK AI 请求', 'warn');
        return;
      }
      const useDesktopCloud = isWailsDesktop() && (st.activeTurnSource ?? st.aiSource) === 'cloud';
      try {
        if (useDesktopCloud) await desktopCloud.aiKill(tid);
        else await api.aiKill(tid);
        const ownerSessId = st.activeTurnSessionId ?? st.activeAiSessionId;
        const nowIso = new Date().toISOString();
        set((s) => {
          let nextSessions = s.aiSessions;
          let nextMessages = s.messages;
          let nextMeta = s.meta;
          if (ownerSessId && s.aiSessions.some((x) => x.id === ownerSessId)) {
            nextSessions = updateSessionById(s.aiSessions, ownerSessId, (sess) => ({
              ...sess,
              updatedAt: nowIso,
              messages: sess.messages.map((m) =>
                m.role === 'ai' && m.turnId === tid && m.pending
                  ? { ...m, pending: false, error: m.error || '已手动终止本次 AI 执行' }
                  : m
              ),
            }));
            const own = nextSessions.find((x) => x.id === ownerSessId);
            if (ownerSessId === s.activeAiSessionId && own) {
              nextMessages = own.messages;
            }
            nextMeta = applySessionsToMeta(
              s.meta,
              nextSessions,
              s.activeLocalAiSessionId,
              s.activeCloudAiSessionId
            );
            persistMetaImmediate(s.filePath, nextMeta);
          }
          return {
            aiSessions: nextSessions,
            messages: nextMessages,
            meta: nextMeta,
            activeTurnId: null,
            activeTurnSource: null,
            activeTurnSessionId: null,
            activeTurnFilePath: null,
          };
        });
        get().showToast(useDesktopCloud ? '已强制终止云端 AI 进程树' : '已强制终止 AI 进程树', 'warn');
      } catch (e) {
        get().showToast(`终止失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
      }
    },

    handleAiEvent: (ev) => {
      set((s) => {
        const desktop = isWailsDesktop();
        const evSource: AiSource = ev.source ?? (desktop ? (s.activeTurnSource ?? s.aiSource) : 'local');
        const evModel = (ev.model || ev.turn?.model || '').trim();
        const evTime = ev.timestamp || new Date().toISOString();
        const evFilePath = (ev.filePath || ev.turn?.filePath || ev.proposal?.filePath || '').trim();

        // Drop WS events that explicitly belong to a different score than the currently open one!
        if (evFilePath && s.filePath && evFilePath !== s.filePath) {
          const ended = ev.type === 'done' || ev.type === 'error';
          if (s.activeTurnId === ev.turnId && ended) {
            return {
              activeTurnId: null,
              activeTurnSource: null,
              activeTurnSessionId: null,
              activeTurnFilePath: null,
            };
          }
          return {};
        }

        // Determine which saved session owns this turn so background turns never corrupt another session!
        let sessions = s.aiSessions;
        let activeLocalId = s.activeLocalAiSessionId;
        let activeCloudId = s.activeCloudAiSessionId;
        let activeAiSessionId = s.activeAiSessionId;

        let ownerSess =
          sessions.find((sess) => sess.messages.some((m) => m.role === 'ai' && m.turnId === ev.turnId)) ??
          (s.activeTurnId === ev.turnId && s.activeTurnSessionId
            ? sessions.find((sess) => sess.id === s.activeTurnSessionId)
            : undefined) ??
          (pendingAiSend && pendingAiSend.filePath === s.filePath && pendingAiSend.source === evSource
            ? sessions.find((sess) => sess.id === pendingAiSend!.sessionId)
            : undefined);

        // If user switched scores while POST /ai/chat was still in flight, ignore its early WS events.
        if (!ownerSess && pendingAiSend && s.filePath && pendingAiSend.filePath !== s.filePath && (!evFilePath || evFilePath === pendingAiSend.filePath)) {
          return {};
        }

        // If user switched to a completely different score while an old turn finished, clear activeTurn cleanly without polluting the new score's chat!
        if (!ownerSess && s.activeTurnId === ev.turnId && s.activeTurnFilePath && s.filePath && s.activeTurnFilePath !== s.filePath) {
          const ended = ev.type === 'done' || ev.type === 'error';
          return ended
            ? {
                activeTurnId: null,
                activeTurnSource: null,
                activeTurnSessionId: null,
                activeTurnFilePath: null,
              }
            : {};
        }

        if (!ownerSess) {
          ownerSess = sessions.find((sess) => sess.id === activeAiSessionId);
        }
        if (!ownerSess) {
          const fresh = createEmptySession(evSource, evTime);
          fresh.messages = [...s.messages];
          sessions = [fresh, ...sessions];
          ownerSess = fresh;
          activeAiSessionId = fresh.id;
          if (evSource === 'cloud') activeCloudId = fresh.id;
          else activeLocalId = fresh.id;
        }
        const ownerSessId = ownerSess.id;
        const viewingOwner = ownerSessId === activeAiSessionId;

        const sessMessages = [...ownerSess.messages];
        let idx = sessMessages.findIndex((m) => m.role === 'ai' && m.turnId === ev.turnId);
        if (idx < 0 && ev.type !== 'proposal' && ev.type !== 'turn_applied') {
          sessMessages.push({
            id: 'a-' + ev.turnId,
            role: 'ai',
            turnId: ev.turnId,
            aiSource: desktop ? evSource : undefined,
            permission: ev.turn?.permission ?? s.permissionMode,
            model: evModel || undefined,
            text: '',
            thoughts: [],
            tools: [],
            pending: true,
            timestamp: evTime,
          });
          idx = sessMessages.length - 1;
        }
        if (idx >= 0) {
          const m = { ...sessMessages[idx] };
          if (desktop && !m.aiSource) m.aiSource = evSource;
          if (!m.permission && ev.turn?.permission) m.permission = ev.turn.permission;
          if (evModel) m.model = evModel;
          if (ev.type === 'thought' && ev.text) m.thoughts = [...m.thoughts, ev.text];
          else if (ev.type === 'delta' && ev.text) m.text += ev.text;
          else if (ev.type === 'tool_call' && ev.toolName) m.tools = [...m.tools, ev.toolName];
          else if (ev.type === 'tool_result' && ev.error) {
            const prevErrs = m.toolErrors ?? [];
            m.toolErrors = [...prevErrs, { toolName: ev.toolName || 'tool', error: ev.error }];
          } else if (ev.type === 'artifact' && ev.artifact) {
            const taggedArt: AiArtifactInfo = desktop
              ? { ...ev.artifact, source: ev.artifact.source ?? evSource }
              : ev.artifact;
            const prevArts = m.artifacts ?? [];
            m.artifacts = [...prevArts.filter((a) => a.id !== taggedArt.id), taggedArt];
          } else if (ev.type === 'error') {
            m.error = ev.error || ev.text || 'AI 错误';
            m.pending = false;
          } else if (ev.type === 'done') {
            if (ev.turn?.artifacts?.length) {
              let merged = [...(m.artifacts ?? [])];
              for (const rawArt of ev.turn.artifacts) {
                const taggedArt: AiArtifactInfo = desktop
                  ? { ...rawArt, source: rawArt.source ?? evSource }
                  : rawArt;
                merged = [...merged.filter((a) => a.id !== taggedArt.id), taggedArt];
              }
              m.artifacts = merged;
            }
            m.pending = false;
          }
          sessMessages[idx] = m;
        }

        const nextSessions = updateSessionById(sessions, ownerSessId, (sess) => ({
          ...sess,
          conversationId: ev.conversationId || sess.conversationId,
          lastModel: evModel || sess.lastModel,
          updatedAt: evTime,
          messages: sessMessages,
        }));
        const updatedOwner = nextSessions.find((x) => x.id === ownerSessId)!;

        let aiArtifacts = s.aiArtifacts;
        if (viewingOwner) {
          const mergeGlobalArtifact = (rawArt: AiArtifactInfo) => {
            const taggedArt: AiArtifactInfo = desktop
              ? { ...rawArt, source: rawArt.source ?? evSource }
              : rawArt;
            aiArtifacts = [taggedArt, ...aiArtifacts.filter((a) => a.id !== taggedArt.id)];
          };
          if (ev.type === 'artifact' && ev.artifact) {
            mergeGlobalArtifact(ev.artifact);
          } else if (ev.type === 'done' && ev.turn?.artifacts?.length) {
            for (const rawArt of ev.turn.artifacts) {
              mergeGlobalArtifact(rawArt);
            }
          }
        }

        let proposals = s.proposals;
        let activeDiffProposalId = s.activeDiffProposalId;
        if (ev.type === 'proposal' && ev.proposal) {
          const taggedProp: PatchProposal = desktop
            ? { ...ev.proposal, source: ev.proposal.source ?? evSource }
            : ev.proposal;
          proposals = [taggedProp, ...s.proposals.filter((p) => p.id !== taggedProp.id)];
          activeDiffProposalId = taggedProp.id;
        }

        let turns = s.turns;
        let activeDiffTurnId = s.activeDiffTurnId;
        if (ev.type === 'turn_applied' && ev.turn) {
          const taggedTurn: TurnRecord = desktop
            ? { ...ev.turn, source: ev.turn.source ?? evSource }
            : ev.turn;
          turns = [taggedTurn, ...s.turns.filter((t) => t.turnId !== taggedTurn.turnId)];
          if (taggedTurn.changed) activeDiffTurnId = taggedTurn.turnId;
        }

        const endedActive = (ev.type === 'done' || ev.type === 'error') && s.activeTurnId === ev.turnId;
        const activeTurnId = endedActive ? null : s.activeTurnId;
        const activeTurnSource = endedActive ? null : s.activeTurnSource;
        const activeTurnSessionId = endedActive ? null : s.activeTurnSessionId;
        const activeTurnFilePath = endedActive ? null : s.activeTurnFilePath;

        const nextMeta = applySessionsToMeta(s.meta, nextSessions, activeLocalId, activeCloudId);
        if (s.filePath) {
          if (ev.type === 'done' || ev.type === 'error' || ev.type === 'artifact' || ev.conversationId) {
            persistMetaImmediate(s.filePath, nextMeta);
          } else if (ev.type === 'delta' || ev.type === 'thought' || ev.type === 'tool_call' || ev.type === 'tool_result') {
            persistMetaDebounced(s.filePath, nextMeta);
          }
        }

        const matchesActiveSource = !desktop || evSource === s.aiSource;
        const aiLastUsedModel = matchesActiveSource && evModel ? evModel : s.aiLastUsedModel;
        const cloudAiStatus =
          desktop && evSource === 'cloud' && evModel && s.cloudAiStatus
            ? {
                ...s.cloudAiStatus,
                status: { ...s.cloudAiStatus.status, lastUsedModel: evModel },
              }
            : s.cloudAiStatus;
        return {
          aiSessions: nextSessions,
          activeAiSessionId,
          activeLocalAiSessionId: activeLocalId,
          activeCloudAiSessionId: activeCloudId,
          messages: viewingOwner ? updatedOwner.messages : s.messages,
          proposals,
          turns,
          aiArtifacts,
          activeDiffProposalId,
          activeDiffTurnId,
          activeTurnId,
          activeTurnSource,
          activeTurnSessionId,
          activeTurnFilePath,
          meta: nextMeta,
          aiLastUsedModel,
          cloudAiStatus,
        };
      });
    },

    acceptProposal: async (id) => {
      const before = get();
      const targetProp = before.proposals.find((x) => x.id === id);
      if (targetProp && targetProp.filePath === before.filePath && before.dirty) {
        get().showToast('当前谱面有未保存的人工编辑，请先保存或撤销后再审批该 AI 补丁', 'warn');
        return;
      }
      const useDesktopCloud = isWailsDesktop() && (targetProp?.source ?? before.aiSource) === 'cloud';
      const reqGen = docGeneration;
      const reqEditVer = editVersion;
      const reqContent = before.content;
      if (approving || inFlight) return;
      if (targetProp && targetProp.id.startsWith('byok-')) {
        if (targetProp.filePath !== before.filePath) {
          get().showToast('该 BYOK 补丁属于其他乐谱文件，请切回对应文件后再审批', 'warn');
          return;
        }
        cancelPendingParse();
        editVersion++;
        parsedContent = targetProp.proposedText;
        const entry: AppliedUndo = {
          label: `BYOK 补丁: ${targetProp.explanation.slice(0, 24)}`,
          beforeText: before.content,
          afterText: targetProp.proposedText,
          prevCaret: before.caret,
          nextCaret: before.caret,
        };
        set((s) => ({
          content: targetProp.proposedText,
          dirty: true,
          undoStack: [...s.undoStack.slice(-199), entry],
          redoStack: [],
          ast: targetProp.previewAst ?? s.ast,
          activeDiffProposalId: s.activeDiffProposalId === id ? null : s.activeDiffProposalId,
          proposals: s.proposals.map((x) => (x.id === id ? { ...x, status: 'accepted' } : x)),
        }));
        scheduleSave(get());
        get().showToast('已接受 BYOK AI 补丁并写入 Undo 栈', 'success');
        return;
      }
      approving = true;
      try {
        const p = useDesktopCloud
          ? await desktopCloud.aiAcceptProposal(id, {
              expectedLocalSha256: targetProp?.filePath === before.filePath ? before.savedSha || undefined : undefined,
              filePath: targetProp?.filePath,
            })
          : await api.aiAcceptProposal(id);
        const st = get();
        const sameDoc = p.filePath === st.filePath && docGeneration === reqGen;
        const editedInFlight = sameDoc && (editVersion !== reqEditVer || st.content !== reqContent);
        if (sameDoc && !editedInFlight) {
          cancelPendingParse();
          editVersion++;
          parsedContent = p.proposedText;
          recordSelfSavedSha(p.afterSha256);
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
            savedSha: p.afterSha256 || st.savedSha,
            dirty: false,
            undoStack: [...st.undoStack.slice(-199), entry],
            redoStack: [],
            ast: p.previewAst ?? st.ast,
            activeDiffProposalId: st.activeDiffProposalId === id ? null : st.activeDiffProposalId,
            proposals: st.proposals.map((x) => (x.id === id ? { ...x, status: 'accepted' } : x)),
          });
          get().showToast(
            useDesktopCloud ? '已接受云端 AI 补丁并同步写入本地 Undo 栈' : '已接受 AI 补丁并写入 Undo 栈',
            'success'
          );
        } else if (editedInFlight) {
          // User continued editing while accept request was in flight: preserve newer local buffer!
          set({
            savedContent: p.proposedText,
            saveState: '存在冲突',
            dirty: true,
            activeDiffProposalId: st.activeDiffProposalId === id ? null : st.activeDiffProposalId,
            proposals: st.proposals.map((x) => (x.id === id ? { ...x, status: 'accepted' } : x)),
          });
          get().showToast(
            '服务端已应用该 AI 补丁，但检测到审批期间您有新输入，已保留当前未保存内容（保存时可对比处理冲突）',
            'warn'
          );
        } else {
          set({
            activeDiffProposalId: st.activeDiffProposalId === id ? null : st.activeDiffProposalId,
            proposals: st.proposals.map((x) => (x.id === id ? { ...x, status: 'accepted' } : x)),
          });
          get().showToast(
            useDesktopCloud ? '已接受云端 AI 补丁并同步至本地工作区' : '已接受 AI 补丁并写入 Undo 栈',
            'success'
          );
        }
      } catch (e) {
        get().showToast(`接受补丁失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
      } finally {
        if (docGeneration === reqGen) { approving = false; scheduleSave(get()); }
      }
    },

    acceptProposalPartial: async (id, acceptedHunkIds) => {
      const before = get();
      const targetProp = before.proposals.find((x) => x.id === id);
      if (!targetProp) return;
      if (targetProp.filePath !== before.filePath) {
        get().showToast('该 AI 补丁属于其他乐谱文件，请切回对应文件后再执行局部审批', 'warn');
        return;
      }
      if (before.dirty) {
        get().showToast('当前谱面有未保存的人工编辑，请先保存或撤销后再审批该 AI 补丁', 'warn');
        return;
      }
      const hunks = extractDiffHunks(targetProp.originalText, targetProp.proposedText);
      const idSet = new Set(acceptedHunkIds);
      if (idSet.size === 0) {
        get().showToast('请至少勾选 1 个改动块', 'warn');
        return;
      }
      if (idSet.size === hunks.length) {
        await get().acceptProposal(id);
        return;
      }
      if (approving || inFlight) return;
      const reqGen = docGeneration;
      const reqEditVer = editVersion;
      const reqContent = before.content;
      const merged = computeHunkMergedText(targetProp.originalText, hunks, idSet);
      approving = true;
      try {
        const parsedAst = await api.parseAST(merged);
        const cur = get();
        if (
          docGeneration !== reqGen ||
          cur.filePath !== targetProp.filePath ||
          editVersion !== reqEditVer ||
          cur.content !== reqContent
        ) {
          get().showToast('局部审批校验期间文档已变更，已取消应用以避免覆盖最新编辑', 'warn');
          return;
        }
        cancelPendingParse();
        editVersion++;
        parsedContent = merged;
        const entry: AppliedUndo = {
          label: `AI 局部采纳 (${idSet.size}/${hunks.length} 块)`,
          beforeText: cur.content,
          afterText: merged,
          prevCaret: cur.caret,
          nextCaret: cur.caret,
        };
        set((s) => ({
          content: merged,
          dirty: true,
          undoStack: [...s.undoStack.slice(-199), entry],
          redoStack: [],
          ast: parsedAst,
          activeDiffProposalId: s.activeDiffProposalId === id ? null : s.activeDiffProposalId,
          proposals: s.proposals.map((x) => (x.id === id ? { ...x, status: 'accepted' } : x)),
        }));
        // Clean up superseded server-side pending proposal quietly if non-BYOK
        if (!id.startsWith('byok-')) {
          const useCloud = isWailsDesktop() && (targetProp.source ?? before.aiSource) === 'cloud';
          void (useCloud ? desktopCloud.aiRejectProposal(id) : api.aiRejectProposal(id)).catch(() => {});
        }
        get().showToast(`已局部采纳 ${idSet.size}/${hunks.length} 处改动并写入 Undo 栈`, 'success');
      } catch (e) {
        get().showToast(`局部合并校验失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
      } finally {
        if (docGeneration === reqGen) {
          approving = false;
          scheduleSave(get());
        }
      }
    },

    rejectProposal: async (id) => {
      const before = get();
      const targetProp = before.proposals.find((x) => x.id === id);
      if (targetProp?.id.startsWith('byok-')) {
        set((s) => ({
          proposals: s.proposals.map((x) => (x.id === id ? { ...x, status: 'rejected' } : x)),
          activeDiffProposalId: s.activeDiffProposalId === id ? null : s.activeDiffProposalId,
        }));
        get().showToast('已拒绝 BYOK 补丁', 'info');
        return;
      }
      const useDesktopCloud = isWailsDesktop() && (targetProp?.source ?? before.aiSource) === 'cloud';
      try {
        if (useDesktopCloud) await desktopCloud.aiRejectProposal(id);
        else await api.aiRejectProposal(id);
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
      const before = get();
      const targetTurn = before.turns.find((x) => x.turnId === turnId);
      if (targetTurn && targetTurn.filePath === before.filePath && before.dirty) {
        get().showToast('当前谱面有未保存的人工编辑，请先保存或撤销后再回滚该轮 AI 修改', 'warn');
        return;
      }
      const useDesktopCloud = isWailsDesktop() && (targetTurn?.source ?? before.aiSource) === 'cloud';
      const reqGen = docGeneration;
      const reqEditVer = editVersion;
      const reqContent = before.content;
      if (approving || inFlight) return;
      approving = true;
      try {
        const tr = useDesktopCloud
          ? await desktopCloud.aiRollbackTurn(turnId)
          : await api.aiRollbackTurn(turnId);
        const stAfterRpc = get();
        const sameDocBeforeParse = tr.filePath === stAfterRpc.filePath && docGeneration === reqGen;
        const editedBeforeParse = sameDocBeforeParse && (editVersion !== reqEditVer || stAfterRpc.content !== reqContent);
        if (sameDocBeforeParse && tr.beforeText !== undefined && !editedBeforeParse) {
          const ast = await api.parseAST(tr.beforeText, false);
          const st = get();
          const sameDocNow = tr.filePath === st.filePath && docGeneration === reqGen;
          const editedDuringParse = sameDocNow && (editVersion !== reqEditVer || st.content !== reqContent);
          if (sameDocNow && !editedDuringParse) {
            cancelPendingParse();
            editVersion++;
            parsedContent = tr.beforeText;
            recordSelfSavedSha(tr.afterSha256);
            const entry: AppliedUndo = {
              label: 'AI 回滚',
              beforeText: st.content,
              afterText: tr.beforeText,
              prevCaret: st.caret,
              nextCaret: st.caret,
            };
            set({
              content: tr.beforeText,
              savedContent: tr.beforeText,
              savedSha: tr.afterSha256 || st.savedSha,
              dirty: false,
              undoStack: [...st.undoStack.slice(-199), entry],
              redoStack: [],
              ast,
              turns: st.turns.map((x) => (x.turnId === turnId ? { ...x, rolledBack: true } : x)),
              activeDiffTurnId: st.activeDiffTurnId === turnId ? null : st.activeDiffTurnId,
            });
            get().showToast(useDesktopCloud ? '已一键回滚云端与本地该轮 AI 修改' : '已一键回滚该轮 AI 修改', 'success');
          } else if (editedDuringParse) {
            set({
              savedContent: tr.beforeText,
              savedSha: tr.afterSha256 || st.savedSha,
              saveState: '存在冲突',
              dirty: true,
              turns: st.turns.map((x) => (x.turnId === turnId ? { ...x, rolledBack: true } : x)),
              activeDiffTurnId: st.activeDiffTurnId === turnId ? null : st.activeDiffTurnId,
            });
            get().showToast(
              '服务端已回滚该轮 AI 修改，但检测到回滚期间您有新输入，已保留当前未保存内容（保存时可对比处理冲突）',
              'warn'
            );
          } else {
            set({
              turns: st.turns.map((x) => (x.turnId === turnId ? { ...x, rolledBack: true } : x)),
              activeDiffTurnId: st.activeDiffTurnId === turnId ? null : st.activeDiffTurnId,
            });
            get().showToast(useDesktopCloud ? '已一键回滚云端与本地该轮 AI 修改' : '已一键回滚该轮 AI 修改', 'success');
          }
        } else if (editedBeforeParse && tr.beforeText !== undefined) {
          set({
            savedContent: tr.beforeText,
            savedSha: tr.afterSha256 || stAfterRpc.savedSha,
            saveState: '存在冲突',
            dirty: true,
            turns: stAfterRpc.turns.map((x) => (x.turnId === turnId ? { ...x, rolledBack: true } : x)),
            activeDiffTurnId: stAfterRpc.activeDiffTurnId === turnId ? null : stAfterRpc.activeDiffTurnId,
          });
          get().showToast(
            '服务端已回滚该轮 AI 修改，但检测到回滚期间您有新输入，已保留当前未保存内容（保存时可对比处理冲突）',
            'warn'
          );
        } else {
          set({
            turns: stAfterRpc.turns.map((x) => (x.turnId === turnId ? { ...x, rolledBack: true } : x)),
            activeDiffTurnId: stAfterRpc.activeDiffTurnId === turnId ? null : stAfterRpc.activeDiffTurnId,
          });
          get().showToast(useDesktopCloud ? '已一键回滚云端与本地该轮 AI 修改' : '已一键回滚该轮 AI 修改', 'success');
        }
      } catch (e) {
        get().showToast(`回滚失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
      } finally {
        if (docGeneration === reqGen) {
          approving = false;
          scheduleSave(get());
        }
      }
    },

    openAiArtifact: async (artifact) => {
      const st = get();
      const desktop = isWailsDesktop();
      const source: AiSource = desktop ? (artifact.source ?? st.aiSource) : 'local';
      set({
        activeArtifact: {
          loading: true,
          info: artifact,
          content: '',
          error: '',
          source,
        },
      });
      try {
        const res =
          desktop && source === 'cloud'
            ? await desktopCloud.aiGetArtifact(artifact.id)
            : await api.aiGetArtifact(artifact.id);
        const cur = get().activeArtifact;
        if (cur && cur.info.id === artifact.id) {
          set({
            activeArtifact: {
              loading: false,
              info: { ...res, source },
              content: res.content,
              error: '',
              source,
            },
          });
        }
      } catch (e) {
        const cur = get().activeArtifact;
        if (cur && cur.info.id === artifact.id) {
          set({
            activeArtifact: {
              ...cur,
              loading: false,
              error: e instanceof Error ? e.message : String(e),
            },
          });
        }
      }
    },

    closeAiArtifact: () => {
      set((s) => ({
        activeArtifact: null,
        gridFocusNonce: s.gridFocusNonce + 1,
      }));
    },

    openAiArtifactExternal: async (id) => {
      try {
        await api.aiOpenArtifactExternal(id);
        get().showToast('已调用系统默认程序打开方案文档', 'info');
      } catch (e) {
        get().showToast(`外部打开失败: ${e instanceof Error ? e.message : String(e)}`, 'danger');
      }
    },

    executeAiPlan: async (artifact) => {
      const st = get();
      if (st.activeTurnId) {
        st.showToast('当前有正在执行的 AI 回合，请先等待完成', 'warn');
        return;
      }
      // Only promote from read-only `plan` to `patch-review`; never silently downgrade `workspace-auto` or `host-unrestricted`!
      const nextPerm: PermissionMode = st.permissionMode === 'plan' ? 'patch-review' : st.permissionMode;
      set({
        permissionMode: nextPerm,
        activeArtifact: null,
        rightTab: 'ai',
      });
      await get().sendAiPrompt(
        nextPerm === 'patch-review'
          ? `我已审阅并认可方案「${artifact.title || artifact.name}」（${artifact.name}）。请严格按此方案实施修改，并使用 tymp_patch_lines 或 tymp_propose_patch 提交补丁供我 Diff 与试听审批。`
          : `我已审阅并认可方案「${artifact.title || artifact.name}」（${artifact.name}）。请严格按此方案实施修改并验证 C99 解析无报错。`
      );
    },

    setActiveDiffProposal: (activeDiffProposalId) => set({ activeDiffProposalId, activeDiffTurnId: null }),
    setActiveDiffTurn: (activeDiffTurnId) => set({ activeDiffTurnId, activeDiffProposalId: null }),

    applyExternalReload: async (path, source, sha256) => {
      const reqGen = docGeneration;
      // SaveScoreChecked broadcasts before the writer receives its SHA. Wait for that
      // acknowledgement before classifying the notification, even if typing continued.
      if (source === 'save' && path === get().filePath && sha256) {
        if (sha256 === get().savedSha || consumeSelfSavedSha(sha256)) {
          consumeSelfSavedSha(sha256);
          return;
        }
        if (get().saveState === '保存中') {
          // A synchronous bridge can notify before saveCurrentFile assigns inFlight.
          await Promise.resolve();
          if (reqGen !== docGeneration) return;
          const pending = inFlight;
          if (pending) await pending;
          if (reqGen !== docGeneration || path !== get().filePath) return;
          if (sha256 === get().savedSha || consumeSelfSavedSha(sha256)) {
            consumeSelfSavedSha(sha256);
            return;
          }
        }
      }
      const st = get();
      if (source === 'cloud-delete') {
        void st.refreshFiles();
        if (path === st.filePath) {
          if (st.dirty) {
            st.showToast(`云端已删除 ${path}，但当前编辑器有未保存改动，已保留缓冲区`, 'warn');
          } else {
            st.showToast(`云端同步已移除 ${path}（本地已留存快照）`, 'info');
          }
        }
        return;
      }
      if (path !== st.filePath) {
        void st.refreshFiles();
        return;
      }
      if (st.dirty) {
        st.showToast(`磁盘文件 ${path} 已被外部 (${source}) 更新；已保留当前未保存改动`, 'warn');
        return;
      }
      const version = editVersion;
      try {
        const res = await api.openFile(path);
        const cur = get();
        if (docGeneration !== reqGen || cur.filePath !== path || cur.dirty ||
            editVersion !== version || cur.savedSha !== st.savedSha) return;
        if (res.content === cur.content) {
          if (res.sha256 && res.sha256 !== cur.savedSha) set({ savedSha: res.sha256 });
          return;
        }
        cancelPendingParse();
        editVersion++;
        const entry: AppliedUndo = {
          label: `热重载 (${source})`,
          beforeText: cur.content,
          afterText: res.content,
          prevCaret: cur.caret,
          nextCaret: cur.caret,
        };
        set({
          content: res.content,
          savedContent: res.content,
          savedSha: res.sha256,
          dirty: false,
          ast: res.ast,
          undoStack: [...cur.undoStack.slice(-199), entry],
          redoStack: [],
        });
        cur.showToast(
          source === 'cloud-sync'
            ? '云端同步已更新当前乐谱，已压入 Undo 栈 (Ctrl+Z 可撤)'
            : source === 'save' ? '其他窗口已保存当前乐谱，已重新加载（Ctrl+Z 可撤销）'
            : `AI (${source}) 已更新乐谱，已压入 Undo 栈 (Ctrl+Z 可撤)`,
          'success'
        );
      } catch {
        // ignore transient errors
      }
    },
  };
});

// Observe actual text changes only. Navigation, playback and parser status never reset the clock.
useStudioStore.subscribe((st, prev) => {
  if (!st.dirty && prev.dirty && st.saveState !== '保存中') clearDraft();
  if (st.content !== prev.content || st.dirty !== prev.dirty ||
      st.autoSaveSeconds !== prev.autoSaveSeconds || st.filePath !== prev.filePath ||
      (st.unsavedPrompt && !prev.unsavedPrompt)) scheduleSave(st);
});
