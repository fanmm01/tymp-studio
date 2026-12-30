import type {
  AiArtifactContent,
  AiModelsResponse,
  AiStreamEvent,
  AstResponse,
  AuthSessionResult,
  AuthStatus,
  DesktopCloudStatus,
  FileReadResult,
  InstrumentCatalog,
  PatchProposal,
  PermissionMode,
  ProjectMeta,
  SnapshotInfo,
  Sv2Instance,
  Sv2InstancesResponse,
  Sv2PushPlan,
  SystemInfo,
  TurnRecord,
  WorkspaceEntry,
} from './types';

export interface ApiError extends Error {
  status?: number;
  code?: string;
  currentSha256?: string;
  expectedSha256?: string;
  mtime?: string;
}

export interface EventHandlers {
  onAi?: (ev: AiStreamEvent) => void;
  onFileChanged?: (info: { path: string; source: string; sha256?: string }) => void;
  onWorkspaceChanged?: (info: { root: string }) => void;
  onCloudStatus?: (status: DesktopCloudStatus) => void;
  onRequestClose?: (info: { filePath?: string }) => void;
}

export interface SyncManifestEntry {
  path: string;
  sha256: string;
  size: number;
  mtime: string;
}

export interface SyncConflictInfo {
  path: string;
  kind?: 'modify' | 'create-exists' | 'delete-modified';
  scopeKey?: string;
  localSha256: string;
  remoteSha256: string;
  baseSha256: string;
  remoteMtime?: string;
  localContent: string;
}

export interface SyncSummary {
  pushed: number;
  pulled: number;
  queued: number;
  conflicts: SyncConflictInfo[];
  errors: string[];
  syncedAt: string;
}

export interface StudioBackend {
  readonly kind: 'remote' | 'offline' | 'hybrid';
  soundFontRequest(): Promise<{ url: string; headers: Record<string, string> }>;
  authStatus(): Promise<AuthStatus>;
  login(secret: string, rememberMe?: boolean): Promise<AuthSessionResult>;
  loginAccount(username: string, password: string, rememberMe?: boolean): Promise<AuthSessionResult>;
  registerAccount(username: string, password: string, inviteCode?: string, rememberMe?: boolean): Promise<AuthSessionResult>;
  redeemInviteCode(inviteCode: string): Promise<{ ok: boolean; aiAccess: boolean; username?: string }>;
  logout(): Promise<{ ok: boolean }>;
  systemInfo(refresh?: boolean): Promise<SystemInfo>;
  instruments(): Promise<InstrumentCatalog>;

  listFiles(dir?: string): Promise<WorkspaceEntry[]>;
  openFile(path: string): Promise<FileReadResult>;
  saveFile(
    path: string,
    content: string,
    reason?: string,
    opts?: { expectedSha256?: string; workspaceRoot?: string; force?: boolean; createOnly?: boolean }
  ): Promise<{ ok: boolean; sha256: string; queued?: boolean }>;
  deleteFile(path: string, opts?: { expectedSha256?: string; workspaceRoot?: string }): Promise<{ ok: boolean; alreadyDeleted?: boolean; queued?: boolean }>;
  createScore(path: string, spec: Record<string, unknown>): Promise<FileReadResult>;
  saveMeta(
    path: string,
    meta: ProjectMeta,
    opts?: { workspaceRoot?: string; keepalive?: boolean }
  ): Promise<{ ok: boolean }>;
  listSnapshots(path: string): Promise<SnapshotInfo[]>;
  readSnapshot(path: string, snapId: string): Promise<{ content: string }>;
  restoreSnapshot(path: string, snapId: string): Promise<FileReadResult>;

  parseAST(content: string, noLyrics?: boolean): Promise<AstResponse>;
  runTool(content: string, subcmd: string, args?: string[]): Promise<{ content: string; log: string; ast: AstResponse }>;
  renderJianpu(
    content: string,
    options: { workIdx?: number; voiceIndices?: number[]; measuresPerRow?: number; showChords?: boolean; showLyrics?: boolean; showFretboards?: boolean }
  ): Promise<{ pages: string[]; html: string }>;
  exportMusicXMLText(content: string, workIdx?: number): Promise<string>;

  exportToWorkspace(srcPath: string, content: string, request: Record<string, unknown>): Promise<{ ok: boolean; outPath: string; log: string; cancelled?: boolean }>;
  exportDownload(srcPath: string, content: string, request: Record<string, unknown>, fallbackName: string): Promise<string>;
  importUpload(
    file: File,
    targetPath?: string,
    parts?: string,
    svpOptions?: import('../import/svpToTymp').SvpImportOptions
  ): Promise<{ file: FileReadResult; log: string }>;

  sv2Instances(): Promise<Sv2InstancesResponse>;
  sv2SetBridgeDir?(dir: string): Promise<Sv2InstancesResponse>;
  sv2Prepare(body: {
    content: string;
    opts: Record<string, unknown>;
    instanceId: string;
    fileGuardKey?: string;
    trackMap?: number[];
  }): Promise<Sv2PushPlan>;
  sv2Confirm(confirmToken: string): Promise<{
    ok: boolean;
    tracksUpdated: number;
    notesWritten: number;
    polyphoneHints: { track: string; index: number; lyric: string; hint: string }[];
  }>;

  aiStatus(): Promise<{ status: SystemInfo['ai']; elevated: boolean; elevatedUntil: string }>;
  aiModels(refresh?: boolean): Promise<AiModelsResponse>;
  aiElevate(secret: string, ttlMinutes?: number): Promise<{ ok: boolean; elevatedUntil: string }>;
  aiChat(req: {
    filePath: string;
    currentText: string;
    prompt: string;
    conversationId?: string;
    model?: string;
    effort?: string;
    permission: PermissionMode;
    sv2AutoPush?: boolean;
    extraDirs?: string[];
    selectionNote?: string;
  }): Promise<{ turnId: string }>;
  aiKill(turnId: string): Promise<{ killed: boolean }>;
  aiAcceptProposal(id: string): Promise<PatchProposal>;
  aiRejectProposal(id: string): Promise<PatchProposal>;
  aiRollbackTurn(turnId: string): Promise<TurnRecord>;
  aiGetArtifact(id: string): Promise<AiArtifactContent>;
  aiOpenArtifactExternal(id: string): Promise<{ ok: boolean }>;

  subscribeEvents(handlers: EventHandlers): () => void;
}

/**
 * Generates a spec-compliant `.tymp` template identical to Go `engine.GenerateNewScore`.
 */
export function generateNewScoreText(rawSpec: Record<string, unknown>): string {
  const title = String(rawSpec.title || '').trim() || 'Untitled Score';
  const author = String(rawSpec.author || '').trim() || 'Composer';
  const key = String(rawSpec.key || '').trim() || 'C';
  const beats = Math.max(1, Math.min(64, Number(rawSpec.beats) || 4));
  const beatType = [1, 2, 4, 8, 16, 32].includes(Number(rawSpec.beatType)) ? Number(rawSpec.beatType) : 4;
  if ((16 * beats) % beatType !== 0) {
    throw new Error(`拍号 ${beats}/${beatType} 每小节为 ${(16 * beats) / beatType} 列，当前 1/16 网格仅支持整数列拍号`);
  }
  const tempo = Number(rawSpec.tempo) > 0 ? Number(rawSpec.tempo) : 120;
  const accu = Number(rawSpec.accu) > 0 ? Number(rawSpec.accu) : 4;
  const measures = Math.max(1, Number(rawSpec.measures) || 16);
  const harmonies = Math.max(0, Number(rawSpec.harmonies) || 0);
  const melodyOct = Number(rawSpec.melodyOct) > 0 && Number(rawSpec.melodyOct) <= 8 ? Number(rawSpec.melodyOct) : 4;
  const rawAbove = Number(rawSpec.aboveAuxRows);
  const aboveAuxRows = Number.isFinite(rawAbove) && rawAbove >= 1 ? Math.min(4, Math.floor(rawAbove)) : 1;
  const stdTuning = ['E2', 'A2', 'D3', 'G3', 'B3', 'E4'];
  const rawTuning = Array.isArray(rawSpec.tuning) ? rawSpec.tuning : [];
  const tuning = stdTuning.map((d, i) => String(rawTuning[i] || '').trim() || d);

  const rawInsts = Array.isArray(rawSpec.instruments)
    ? (rawSpec.instruments as Array<{ id?: string; name?: string; program?: number; octave?: number }>)
    : [];
  const instruments =
    rawInsts.length > 0
      ? rawInsts
      : [{ id: 'PNO', name: 'Acoustic Grand Piano', program: 1, octave: 4 }];

  const gt = `&gt: {a=${tuning[0]},b=${tuning[1]},c=${tuning[2]},d=${tuning[3]},e=${tuning[4]},f=${tuning[5]}}`;
  const firstHead = `{ |${beats}/${beatType} |=${key} |vb${tempo} ${gt}}`;

  let chaBef = 64;
  if (firstHead.length + 2 > chaBef) chaBef = Math.ceil((firstHead.length + 5) / 4) * 4;
  instruments.forEach((ins, i) => {
    const oct = ins.octave && ins.octave > 0 ? ins.octave : 4;
    const h = `(Accomponiment#${i}:${ins.id || `INST${i + 1}`}<${ins.name || ins.id || `INST${i + 1}`}; >${oct}`;
    if (h.length + 2 > chaBef) chaBef = Math.ceil((h.length + 5) / 4) * 4;
  });

  const pad = (h: string, m: string) => `${h.length < chaBef ? h + ' '.repeat(chaBef - h.length) : h}||${m}\n`;
  const mcols = Math.max(1, Math.floor((16 * beats) / beatType));
  const beatCols = mcols % beats === 0 ? Math.max(1, mcols / beats) : Math.max(1, Math.floor((accu * 4) / beatType));
  let ruler = '';
  for (let m = 0; m < measures; m++) {
    for (let c = 0; c < mcols; c++) {
      ruler += c === 0 ? '|' : c % beatCols === 0 ? '.' : ' ';
    }
  }

  let out = `${title} by ${author}\n`;
  out += `instruments: ${instruments.map((ins, i) => ins.id || `INST${i + 1}`).join(', ')}\n`;
  out += pad('#timestamp:', ruler);
  out += pad(firstHead, '');
  out += pad('chords,eg.C,Am,Bmin7:', '');
  for (let a = 0; a < aboveAuxRows; a++) out += pad('', '');
  out += pad(`/*LV.pitch range of 1st note:*/ >${melodyOct}`, '');
  out += pad('', '');
  out += pad('/*lyrics*/', '');
  for (let h = 0; h < harmonies; h++) {
    for (let a = 0; a < aboveAuxRows; a++) out += pad('', '');
    out += pad('[/*Harmony*/', '');
    out += pad('', '');
    out += pad('/*lyrics*/', '');
  }
  out += pad('#timestamp:', ruler);
  instruments.forEach((ins, i) => {
    const oct = ins.octave && ins.octave > 0 ? ins.octave : 4;
    const id = ins.id || `INST${i + 1}`;
    const name = ins.name || id;
    for (let a = 0; a < aboveAuxRows; a++) out += pad('', '');
    out += pad(`(Accomponiment#${i}:${id}<${name}; >${oct}`, '');
    out += pad('', '');
    if (i !== 0 && i % 5 === 0) out += pad('#timestamp:', ruler);
  });
  out += pad('}', '');
  return out;
}
