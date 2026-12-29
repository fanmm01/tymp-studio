export interface AstWork {
  index: number;
  title: string;
  author: string;
  maxCol: number;
  maxMeasure: number;
}

export interface AstTimeSeg {
  work: number;
  group: number;
  startCol: number;
  measureBase: number;
  mcols: number;
  beats: number;
  beatType: number;
  accu: number;
  fifths: number;
  isMinor: boolean;
  keyRoot?: string;
  keyAlter?: number;
  tempo: number;
  displayTempo?: number;
  tempoUnit?: 'quarter' | 'dotted-quarter';
  tempoMode?: 'quarter' | 'relative';
  tempoValid?: boolean;
}

export interface AstGroup {
  index: number;
  work: number;
  headLine: number;
  tailLine: number;
  accompSplitLine: number;
}

export type RowRole =
  | 'meta'
  | 'group_head'
  | 'group_tail'
  | 'timestamp'
  | 'chord'
  | 'lyric'
  | 'numeric'
  | 'aux'
  | 'blank'
  | 'comment';

export interface AstRow {
  line: number; // 1-based
  role: RowRole;
  headLen: number;
  groupIdx: number;
  voiceIdx: number;
  ownerVoiceIdx: number;
  pipeSpans: [number, number][];
}

export interface AstGraceNote {
  degree: number;
  step: string;
  alter: number;
  octave: number;
  midi: number;
}

export interface AstNote {
  fixedAlter?: number;
  col: number;
  srcCol?: number;
  dur: number;
  durNum: number;
  durDen: number;
  grpId: number;
  grpOrd: number;
  step: string;
  alter: number;
  octave: number;
  midi: number;
  degree: number;
  isRest: boolean;
  isChord: boolean;
  noLyric: boolean;
  pct: number;
  tmActual: number;
  tmNormal: number;
  tupletPos: number;
  tieStart: boolean;
  tieStop: boolean;
  tieLyric: boolean;
  lyricSlot: number; // 0..M-1 for attachable notes; -1 for rest/chord/noLyric
  originKind: number; // 0=direct, 1=mark, 2=@lN copy, 3=@lN^M harmony, 4=eq
  srcLine: number;
  srcSym: number;
  extraOct: number;
  lyric: string | null;
  lyricRuby?: string | null;
  auxMarks: string[];
  graceKind?: 'acciaccatura' | 'appoggiatura' | 'after';
  graces?: AstGraceNote[];
  ornaments?: string[];
  trillAlter?: number;
}

export interface AstVoice {
  index: number;
  id: string;
  protoId: string;
  nameEn: string;
  nameZh: string;
  line: number; // 1-based physical line number
  groupIdx: number;
  workIdx: number;
  isMelody: boolean;
  isHarmony: boolean;
  isAccomp: boolean;
  isEmpty?: boolean;
  program: number;
  kind: number; // 0=pitched, 1=unpitched, 2=drumkit
  unpitched: number;
  clef: 'G' | 'F' | 'percussion';
  transpose: number;
  octaveBase: number;
  auxAboveLines: number[]; // nearest-to-voice first (1-based)
  auxBelowLines: number[]; // nearest-to-voice first (1-based)
  lyricLines: number[];    // 1-based
  notes: AstNote[];
}

export interface AstChord {
  work: number;
  group: number;
  line: number;
  col: number;
  raw: string;
  root: string;
  alter: number;
  kind: string;
  quality?: string;
  isNone: boolean;
  bassStep: string | null;
  bassAlter: number;
}

export interface AstMark {
  name: string;
  param: string;
  kind: number;
  chordRelative: boolean;
  voicingG: boolean;
  nUnits: number;
  defLine: number;
  scopeId: string;
  content: string;
}

export interface AstDirection {
  work: number;
  col: number;
  kind: 'tempo' | 'words' | 'dynamic' | 'wedge' | 'fermata';
  tempoKind?: 'vb' | 'vbr' | 'vs' | 'vr' | 'atempo' | 'rit' | 'rall' | 'accel' | 've' | 'fermata' | '';
  level: number;
  tempo: number;
  displayTempo?: number;
  tempoUnit?: 'quarter' | 'dotted-quarter';
  ratioFrom?: number;
  ratioTo?: number;
  scope: number;
  partRow: number;
  text: string;
}

export interface AstDiagnostic {
  severity: 'info' | 'warning' | 'error';
  line: number;
  col: number;
  code: string;
  message: string;
}

export interface AstResponse {
  version: number;
  parseMs: number;
  headWidth: number;
  works: AstWork[];
  timeSegs: AstTimeSeg[];
  groups: AstGroup[];
  rows: AstRow[];
  voices: AstVoice[];
  chords: AstChord[];
  marks: AstMark[];
  directions: AstDirection[];
  diagnostics: AstDiagnostic[];
}

export interface InstrumentProto {
  id: string;
  name: string;
  chinese: string;
  program: number;
  kind: number;
  unpitched: number;
  clef: string;
  transpose: number;
}

export interface InstrumentCatalog {
  groups: { name: string; chinese: string; start: number; end: number }[];
  prototypes: InstrumentProto[];
}

export interface WorkspaceEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  modTime: string;
  isScore: boolean;
}

export interface MixerChannel {
  volume: number;
  pan: number;
  mute: boolean;
  solo: boolean;
}

export interface SparseLyricDraft {
  voiceLine: number;
  slot: number;
  col: number;
  text: string;
}

export interface LyricPronunciation {
  voiceLine: number;
  slot: number;
  col: number;
  lyricText: string;
  ruby: string;
  lang?: string;
}

export interface StoredChatToolError {
  toolName: string;
  error: string;
}

export interface StoredChatMessage {
  id: string;
  role: 'user' | 'ai';
  turnId?: string;
  aiSource?: AiSource;
  permission?: PermissionMode;
  requestedModel?: string;
  model?: string;
  text: string;
  thoughts: string[];
  tools: string[];
  toolErrors?: StoredChatToolError[];
  artifacts?: AiArtifactInfo[];
  error?: string;
  pending?: boolean;
  timestamp: string;
}

export interface AiSessionRecord {
  id: string;
  title: string;
  source: AiSource;
  conversationId?: string;
  createdAt: string;
  updatedAt: string;
  lastModel?: string;
  messages: StoredChatMessage[];
}

export interface ProjectMeta {
  version: number;
  pitchMode?: PitchMode;
  auxMode?: AuxMode;
  collapsedVoices?: number[];
  mixer?: Record<string, MixerChannel>;
  conversationId?: string;
  cloudConversationId?: string;
  aiSessions?: AiSessionRecord[];
  activeAiSessionId?: string;
  activeCloudAiSessionId?: string;
  sv2InstanceId?: string;
  sv2ProjectFilter?: string;
  lyricDrafts?: SparseLyricDraft[];
  lyricPronunciations?: LyricPronunciation[];
  vocalEngineByVoice?: Record<string, 'instrument' | 'diffsinger' | 'formant'>;
  vocalSingerByVoice?: Record<string, string>;
  vocalLangByVoice?: Record<string, SvsLanguage>;
  vocalExpression?: SvsExpressionParams;
  reverbPreset?: ReverbPreset;
  chordAccompMode?: ChordAccompMode;
  customKeymap?: Record<string, string>;
}

export type SvsLanguage = 'auto' | 'mandarin' | 'cantonese' | 'japanese' | 'english' | 'korean';
export type ReverbPreset = 'off' | 'studio' | 'hall';
export type ChordAccompMode = 'off' | 'block' | 'arpeggio';

export interface SvsExpressionParams {
  breathiness?: number; // -1.0 .. +1.0 (0 = neutral)
  tension?: number;     // -1.0 .. +1.0 (0 = neutral)
  gender?: number;      // -1.0 .. +1.0 (0 = neutral)
  velocity?: number;    // 0.5 .. 1.5 (1.0 = neutral)
  vibratoDepth?: number;// 0.0 .. 2.0 (1.0 = neutral)
  autoBreath?: boolean; // auto insert AP before phrase after rest >= 0.35s
}

export type PitchMode = 'octave-band' | 'diatonic-roll' | 'chromatic-roll';
export type AuxMode = 'auto' | 'expanded' | 'compact';
export type EditMode = 'edit' | 'aux-ins';
export type PermissionMode = 'plan' | 'patch-review' | 'workspace-auto' | 'host-unrestricted';
export type AiSource = 'local' | 'cloud';

export interface AuthStatus {
  authEnabled: boolean;
  authenticated: boolean;
  accountsEnabled?: boolean;
  allowRegister?: boolean;
  username?: string;
  role?: 'local' | 'admin' | 'user' | '';
  aiAccess?: boolean;
  aiInviteConfigured?: boolean;
  rememberMe?: boolean;
  expiresAt?: string;
  allowAiFullAccess: boolean;
  elevated: boolean;
  elevatedUntil: string;
}

export interface AuthSessionResult {
  ok: boolean;
  expiresAt: string;
  rememberMe?: boolean;
  token?: string;
  username?: string;
  role?: 'local' | 'admin' | 'user' | '';
  aiAccess?: boolean;
}

export interface AiModelInfo {
  id: string;
  name: string;
}

export interface AiModelsResponse {
  models: AiModelInfo[];
  defaultModel: string;
  lastUsedModel: string;
  error?: string;
}

export interface SystemInfo {
  version: string;
  mode: 'desktop' | 'web';
  workspaceRoot: string;
  authEnabled: boolean;
  allowAiFullAccess: boolean;
  capabilities: {
    museScore4Path: string;
    hasMuseScore4: boolean;
    browserPath: string;
    hasJianpuPdf: boolean;
    hasSvpC: boolean;
  };
  soundFont: { name: string; path: string; size: number; found: boolean };
  ai: {
    hasAgy: boolean;
    disabled?: boolean;
    agyPath: string;
    allowAiFullAccess: boolean;
    activeTurnId?: string;
    defaultModel?: string;
    lastUsedModel?: string;
    models?: AiModelInfo[];
  };
  sv2BridgeDir: string;
}

export interface FileReadResult {
  path: string;
  displayPath?: string;
  isExternal?: boolean;
  content: string;
  sha256: string;
  meta: ProjectMeta;
  ast: AstResponse;
  parseError?: string;
}

export interface ExternalFileEntry {
  handle: string;
  absPath: string;
  name: string;
  openedAt: string;
  exists: boolean;
}

export interface SvsVoicebankInfo {
  id: string;
  name: string;
  languages: string[];
  approxSizeMb?: number;
  homepage?: string;
  downloadUrl?: string;
  mirrorUrls?: string[];
  license?: string;
  attribution?: string;
  description?: string;
  preset: boolean;
  installed: boolean;
  ready: boolean;
  installDir?: string;
  installedAt?: string;
  sizeBytes?: number;
  missingReason?: string;
  hasDurationModel?: boolean;
  hasPitchModel?: boolean;
  hasVarianceModel?: boolean;
}

export interface SvsInstallProgress {
  voicebankId: string;
  state: 'idle' | 'downloading' | 'extracting' | 'done' | 'error';
  percent: number;
  downloadedBytes: number;
  totalBytes: number;
  message?: string;
}

export interface SvsStatus {
  available: boolean;
  deploymentScope?: 'android-native' | 'desktop-local' | 'web-opfs';
  workerScript?: string;
  pythonPath?: string;
  hasOnnxRuntime: boolean;
  hasPyPinyin: boolean;
  providers?: string[];
  workerLoaded: boolean;
  voicebanksDir?: string;
  voicebanks: SvsVoicebankInfo[];
  cacheCount: number;
  cacheBytes: number;
  maxCacheBytes: number;
  freeStorageBytes?: number;
  installProgress?: SvsInstallProgress;
  runtimeHint?: string;
}

export interface SvsPhraseNote {
  midi: number;
  startSec: number;
  durSec: number;
  lyric: string;
  ruby?: string;
  velocity?: number;
  isGliss?: boolean;
  breathBefore?: boolean;
}

export interface PatchProposal {
  id: string;
  turnId: string;
  source?: AiSource;
  workspaceRoot?: string;
  filePath: string;
  baseSha256?: string;
  afterSha256?: string;
  explanation: string;
  originalText: string;
  proposedText: string;
  originalAst?: AstResponse;
  previewAst?: AstResponse;
  status: 'pending' | 'accepted' | 'rejected';
  createdAt: string;
}

export interface AiArtifactInfo {
  id: string;
  turnId: string;
  conversationId: string;
  source?: AiSource;
  name: string;
  title: string;
  kind: 'plan' | 'walkthrough' | 'markdown' | string;
  sizeBytes: number;
  updatedAt: string;
}

export interface AiArtifactContent extends AiArtifactInfo {
  content: string;
}

export interface TurnRecord {
  turnId: string;
  source?: AiSource;
  conversationId?: string;
  filePath: string;
  permission: PermissionMode;
  requestedModel?: string;
  model?: string;
  prompt: string;
  startedAt: string;
  finishedAt?: string;
  beforeText?: string;
  afterText?: string;
  afterSha256?: string;
  beforeAst?: AstResponse;
  afterAst?: AstResponse;
  changed: boolean;
  rolledBack: boolean;
  toolCalls?: string[];
  artifacts?: AiArtifactInfo[];
}

export interface AiStreamEvent {
  type: 'started' | 'thought' | 'delta' | 'tool_call' | 'tool_result' | 'artifact' | 'proposal' | 'turn_applied' | 'done' | 'error';
  source?: AiSource;
  turnId: string;
  conversationId?: string;
  filePath?: string;
  model?: string;
  text?: string;
  toolName?: string;
  toolArgs?: unknown;
  artifact?: AiArtifactInfo;
  proposal?: PatchProposal;
  turn?: TurnRecord;
  error?: string;
  timestamp: string;
}

export interface Sv2Instance {
  instanceId: string;
  label: string;
  projectFile: string;
  online: boolean;
  enabled?: boolean;
  allowEval: boolean;
  hostVersion?: string;
  bridgeVersion?: string;
  updatedAt: number;
}

export interface Sv2InstancesResponse {
  instances: Sv2Instance[];
  bridgeDir: string;
  hiddenStale?: number;
  processRunning?: boolean;
  processCount?: number;
}

export interface Sv2PushPlan {
  confirmToken: string;
  instanceId: string;
  label: string;
  projectFile: string;
  fileGuardKey: string;
  trackMappings: { sourceVoiceIndex: number; sourceName: string; targetTrackIndex: number; noteCount: number }[];
  totalNotes: number;
  meterCount: number;
  tempoCount: number;
  expiresAt: string;
  warnings?: string[];
}

export interface SnapshotInfo {
  id: string;
  path: string;
  created: string;
  size: number;
  reason: string;
}

export interface DesktopCloudConflict {
  path: string;
  kind: 'modify' | 'create-exists' | 'delete-modified';
  scopeKey?: string;
  localSha256: string;
  remoteSha256: string;
  baseSha256: string;
  remoteMtime?: string;
  detail?: string;
}

export interface DesktopCloudSummary {
  pushed: number;
  pulled: number;
  deleted: number;
  metaSynced: number;
  skipped: number;
  conflicts: DesktopCloudConflict[];
  errors: string[];
  changedPaths?: string[];
  syncedAt: string;
}

export interface DesktopCloudStatus {
  enabled: boolean;
  autoSyncOnSave: boolean;
  serverUrl: string;
  connected: boolean;
  authKind?: string;
  username?: string;
  role?: string;
  aiAccess: boolean;
  aiInviteConfigured: boolean;
  remoteWorkspace?: string;
  localWorkspace?: string;
  scopeKey?: string;
  expiresAt?: string;
  rememberMe?: boolean;
  rememberPassword?: boolean;
  savedUsername?: string;
  hasSavedPassword?: boolean;
  sessionExpired?: boolean;
  syncing: boolean;
  lastSyncAt?: string;
  lastError?: string;
  lastSummary?: DesktopCloudSummary;
  conflicts: DesktopCloudConflict[];
  trackedCount: number;
}

export interface DesktopCloudPingResult {
  ok: boolean;
  latencyMs: number;
  apiVersion?: number;
  headless?: boolean;
  authEnabled: boolean;
  authenticated: boolean;
  accountsEnabled: boolean;
  allowRegister: boolean;
  username?: string;
  role?: string;
  aiAccess?: boolean;
  version?: string;
  capabilities?: Record<string, boolean>;
  error?: string;
}

export interface DesktopCloudManifest {
  workspaceRoot: string;
  generatedAt: string;
  entries: Array<{ path: string; sha256: string; size: number; mtime: string }>;
}

export interface DesktopCloudSingleResult {
  ok: boolean;
  path: string;
  direction: 'push' | 'pull';
  sha256?: string;
  conflict?: DesktopCloudConflict;
  message: string;
}

export interface DesktopCloudAiStatus {
  connected: boolean;
  serverUrl?: string;
  username?: string;
  role?: string;
  aiAccess: boolean;
  aiInviteConfigured: boolean;
  allowAiFullAccess: boolean;
  elevated: boolean;
  elevatedUntil?: string;
  status: SystemInfo['ai'];
  error?: string;
}

export interface AudioToolsModelInfo {
  id: string;
  name: string;
  category: 'vocal' | 'karaoke' | 'instrumental' | 'transcribe' | 'custom' | string;
  approxSizeMb: number;
  homepage?: string;
  downloadUrl?: string;
  mirrorUrls?: string[];
  license: string;
  attribution?: string;
  description: string;
  preset: boolean;
  installed: boolean;
  filePath?: string;
  installedAt?: string;
  sizeBytes?: number;
  targetStem?: string;
}

export interface AudioToolsInstallProgress {
  modelId: string;
  state: 'idle' | 'downloading' | 'done' | 'error';
  percent: number;
  downloadedBytes: number;
  totalBytes: number;
  message?: string;
}

export interface AudioToolsStatus {
  available: boolean;
  workerScript?: string;
  pythonPath?: string;
  hasOnnxRuntime: boolean;
  hasNumpy: boolean;
  hasScipy: boolean;
  hasSoundfile: boolean;
  providers?: string[];
  workerLoaded: boolean;
  modelsDir?: string;
  models: AudioToolsModelInfo[];
  installProgress?: AudioToolsInstallProgress;
  runtimeHint?: string;
}
