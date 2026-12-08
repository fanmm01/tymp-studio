/**
 * Pure offline StudioBackend powered by:
 *   - Pure ISO C99 `tymp-core.wasm` inside `tympCore.worker.ts` (zero `exec()`, Decision D5 `.svp` v196)
 *   - `LocalWorkspaceStore` (Capacitor `Documents/TympStudio` -> OPFS -> IndexedDB)
 *   - Pure TS `renderJianpuSVG` & `buildSmfFromAst`
 *   - `fflate` for `.mxl` compressed MusicXML decompression
 */
import { unzipSync } from 'fflate';
import { renderJianpuSVG } from '../export/jianpuSvg';
import { buildSmfFromAst } from '../export/smfBuilder';
import { exportNativeFile } from '../platform/mobileBridge';
import { localWorkspace, normalizeRelPath } from '../storage/opfsStore';
import { wasmCore } from '../workers/tympCoreClient';
import { generateNewScoreText, type ApiError, type StudioBackend } from './backend';
import type { AstResponse, FileReadResult, ProjectMeta, SystemInfo } from './types';

const enc = new TextEncoder();
const decUtf8 = new TextDecoder('utf-8', { fatal: false });

function decodeTextBuffer(bytes: Uint8Array): { text: string; note: string } {
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { text: decUtf8.decode(bytes.subarray(3)), note: 'imported UTF-8 (stripped BOM)' };
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(bytes.subarray(2)), note: 'imported UTF-16 LE' };
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { text: new TextDecoder('utf-16be').decode(bytes.subarray(2)), note: 'imported UTF-16 BE' };
  }
  return { text: decUtf8.decode(bytes), note: 'imported UTF-8 text' };
}

/** Resolves root MusicXML inside a `.mxl` archive using `META-INF/container.xml` per MXL spec. */
export function extractMxlToXml(bytes: Uint8Array): string {
  const entries = unzipSync(bytes);
  const byNorm = new Map<string, Uint8Array>();
  for (const [name, data] of Object.entries(entries)) {
    const norm = name.replace(/\\/g, '/').replace(/^\/+/, '');
    if (norm.includes('..')) continue;
    byNorm.set(norm, data);
  }
  const container = byNorm.get('META-INF/container.xml');
  if (container) {
    const cxml = decUtf8.decode(container);
    const m = /full-path\s*=\s*"([^"]+)"/i.exec(cxml);
    if (m && m[1]) {
      const target = m[1].replace(/\\/g, '/').replace(/^\/+/, '');
      const hit = byNorm.get(target);
      if (hit && hit.byteLength > 0) return decUtf8.decode(hit);
    }
  }
  for (const [k, v] of byNorm.entries()) {
    const low = k.toLowerCase();
    if (low.startsWith('meta-inf/')) continue;
    if ((low.endsWith('.musicxml') || low.endsWith('.xml')) && v.byteLength > 0) {
      return decUtf8.decode(v);
    }
  }
  throw new Error('MXL 归档中未找到有效的 MusicXML 乐谱文件');
}

function makeOfflineErr(feature: string): Error {
  return new Error(`${feature}需要连接自托管 Tymp Studio 服务端，请点击顶部状态胶囊切至「在线同步」或「远端直连」模式并配对节点。`);
}

function emptyAstFallback(): AstResponse {
  return {
    version: 1,
    parseMs: 0,
    headWidth: 64,
    works: [],
    timeSegs: [],
    groups: [],
    rows: [],
    voices: [],
    chords: [],
    marks: [],
    directions: [],
    diagnostics: [],
  };
}

export class LocalWasmBackend implements StudioBackend {
  public readonly kind = 'offline' as const;

  public async soundFontRequest() {
    return { url: '/api/v1/audio/soundfont', headers: {} };
  }

  public async authStatus() {
    return {
      authEnabled: false,
      authenticated: true,
      allowAiFullAccess: false,
      elevated: false,
      elevatedUntil: '',
    };
  }

  public async login() {
    return { ok: true, expiresAt: new Date(Date.now() + 86400_000).toISOString() };
  }

  public async logout() {
    return { ok: true };
  }

  public async systemInfo(): Promise<SystemInfo> {
    return {
      version: '1.0-mobile-wasm',
      mode: 'web',
      workspaceRoot: 'local://TympStudio',
      authEnabled: false,
      allowAiFullAccess: false,
      capabilities: {
        museScore4Path: '',
        hasMuseScore4: false,
        browserPath: '',
        hasJianpuPdf: false,
        hasSvpC: true, // Decision D5 pure C99 .svp v196 works 100% offline in WASM!
      },
      soundFont: { name: 'Built-in WebAudio Synth', path: '', size: 0, found: false },
      ai: { hasAgy: false, agyPath: '', allowAiFullAccess: false },
      sv2BridgeDir: '',
    };
  }

  public async instruments() {
    return wasmCore.listInstruments();
  }

  public async listFiles(dir = '') {
    return localWorkspace.listFiles(dir);
  }

  public async openFile(path: string): Promise<FileReadResult> {
    const rec = await localWorkspace.readFile(path);
    if (!rec) {
      const err = new Error(`未找到本地文件: ${path}`) as ApiError;
      err.status = 404;
      throw err;
    }
    const meta = await localWorkspace.readMeta(rec.path);
    let ast = emptyAstFallback();
    let parseError: string | undefined;
    try {
      ast = await wasmCore.parseAST(rec.content, false);
    } catch (e) {
      parseError = e instanceof Error ? e.message : String(e);
    }
    return {
      path: rec.path,
      content: rec.content,
      sha256: rec.sha256,
      meta,
      ast,
      parseError,
    };
  }

  public async saveFile(
    path: string,
    content: string,
    reason = 'save',
    opts?: { expectedSha256?: string; workspaceRoot?: string; force?: boolean }
  ) {
    if (opts?.expectedSha256 && !opts.force) {
      const cur = await localWorkspace.readFile(path);
      if (cur && cur.sha256 !== opts.expectedSha256) {
        const err = new Error('本地文件已被其他标签页修改') as ApiError;
        err.status = 409;
        err.code = 'conflict';
        err.expectedSha256 = opts.expectedSha256;
        err.currentSha256 = cur.sha256;
        throw err;
      }
    }
    const res = await localWorkspace.writeFile(path, content, reason, true);
    return { ok: true, sha256: res.sha256 };
  }

  public async deleteFile(path: string) {
    await localWorkspace.deleteFile(path);
    return { ok: true };
  }

  public async createScore(path: string, spec: Record<string, unknown>): Promise<FileReadResult> {
    let norm = normalizeRelPath(path);
    if (!norm.toLowerCase().endsWith('.tymp')) norm += '.tymp';
    const existing = await localWorkspace.readFile(norm);
    if (existing) {
      const err = new Error(`文件已存在: ${norm}`) as ApiError;
      err.status = 409;
      throw err;
    }
    const content = generateNewScoreText(spec);
    const saved = await localWorkspace.writeFile(norm, content, 'new', false);
    const ast = await wasmCore.parseAST(content, false);
    return { path: norm, content, sha256: saved.sha256, meta: { version: 1 }, ast };
  }

  public async saveMeta(path: string, meta: ProjectMeta) {
    await localWorkspace.writeMeta(path, meta);
    return { ok: true };
  }

  public async listSnapshots(path: string) {
    return localWorkspace.listSnapshots(path);
  }

  public async restoreSnapshot(path: string, snapId: string): Promise<FileReadResult> {
    const r = await localWorkspace.restoreSnapshot(path, snapId);
    const meta = await localWorkspace.readMeta(path);
    const ast = await wasmCore.parseAST(r.content, false);
    return { path: normalizeRelPath(path), content: r.content, sha256: r.sha256, meta, ast };
  }

  public async parseAST(content: string, noLyrics = false) {
    return wasmCore.parseAST(content, noLyrics);
  }

  public async runTool(content: string, subcmd: string, args: string[] = []) {
    const next = await wasmCore.runTool(content, subcmd, args);
    const ast = await wasmCore.parseAST(next, false);
    return { content: next, log: `WASM tympTools ${subcmd} 完成`, ast };
  }

  public async renderJianpu(
    content: string,
    options: { workIdx?: number; voiceIndices?: number[]; measuresPerRow?: number; showChords?: boolean; showLyrics?: boolean }
  ) {
    const ast = await wasmCore.parseAST(content, false);
    return renderJianpuSVG(ast, options);
  }

  /** Builds raw export bytes offline for all formats supported without MuseScore 4. */
  public async buildOfflineExportBytes(
    srcPath: string,
    content: string,
    request: Record<string, unknown>,
    fallbackName?: string
  ): Promise<{ filename: string; bytes: Uint8Array; mime: string }> {
    const fmt = String(request.format || 'tymp').toLowerCase();
    const stem = (srcPath.split('/').pop() || 'score').replace(/\.[^.]+$/, '') || 'score';
    const outName = String(request.outName || '').trim();
    const workIdx = typeof request.workIdx === 'number' ? request.workIdx : 0;

    switch (fmt) {
      case 'tymp':
        return {
          filename: outName || fallbackName || `${stem}.tymp`,
          bytes: enc.encode(content),
          mime: 'text/plain;charset=utf-8',
        };
      case 'expanded': {
        const bytes = await wasmCore.exportMusicXML(content, {
          noLyrics: Boolean(request.noLyrics),
          dumpExpanded: true,
          workIdx,
        });
        return {
          filename: outName || `${stem}.expanded.tymp`,
          bytes,
          mime: 'text/plain;charset=utf-8',
        };
      }
      case 'musicxml':
      case 'xml': {
        const bytes = await wasmCore.exportMusicXML(content, {
          noLyrics: Boolean(request.noLyrics),
          dumpExpanded: false,
          workIdx,
        });
        return {
          filename: outName || `${stem}.musicxml`,
          bytes,
          mime: 'application/vnd.recordare.musicxml+xml;charset=utf-8',
        };
      }
      case 'svp': {
        const svpOpts = (request.svpOpts as Record<string, unknown> | undefined) ?? {};
        const bytes = await wasmCore.exportSVP(content, { ...svpOpts, workIdx });
        return {
          filename: outName || `${stem}.svp`,
          bytes,
          mime: 'application/json;charset=utf-8',
        };
      }
      case 'mid':
      case 'midi': {
        const ast = await wasmCore.parseAST(content, false);
        const bytes = buildSmfFromAst(ast, workIdx);
        return {
          filename: outName || `${stem}.mid`,
          bytes,
          mime: 'audio/midi',
        };
      }
      case 'jianpu-svg':
      case 'jianpu-html': {
        const jpOpts = (request.jianpuOpts as Record<string, unknown> | undefined) ?? {};
        const ast = await wasmCore.parseAST(content, false);
        const res = renderJianpuSVG(ast, {
          workIdx,
          measuresPerRow: Number(jpOpts.measuresPerRow) || 4,
          showChords: jpOpts.showChords !== false,
          showLyrics: jpOpts.showLyrics !== false,
          voiceIndices: Array.isArray(jpOpts.voiceIndices) ? (jpOpts.voiceIndices as number[]) : undefined,
        });
        return {
          filename: outName || `${stem}_jianpu.html`,
          bytes: enc.encode(res.html),
          mime: 'text/html;charset=utf-8',
        };
      }
      default:
        throw makeOfflineErr(`导出 ${fmt.toUpperCase()}（依赖 MuseScore 4 / 无头打印）`);
    }
  }

  public canExportOffline(format: string): boolean {
    return ['tymp', 'expanded', 'musicxml', 'xml', 'svp', 'mid', 'midi', 'jianpu-svg', 'jianpu-html'].includes(
      format.toLowerCase()
    );
  }

  public async exportToWorkspace(srcPath: string, content: string, request: Record<string, unknown>) {
    const res = await this.buildOfflineExportBytes(srcPath, content, request);
    await exportNativeFile(res.filename, res.bytes, res.mime);
    return {
      ok: true,
      outPath: `exports/${res.filename}`,
      log: `离线 WASM 已生成 ${res.filename}（${res.bytes.byteLength} 字节）`,
    };
  }

  public async exportDownload(srcPath: string, content: string, request: Record<string, unknown>, fallbackName: string) {
    const res = await this.buildOfflineExportBytes(srcPath, content, request, fallbackName);
    return exportNativeFile(res.filename, res.bytes, res.mime);
  }

  public async importUpload(file: File, targetPath = '', parts = '') {
    const buf = new Uint8Array(await file.arrayBuffer());
    if (buf.byteLength === 0) {
      throw new Error(`文件 "${file.name}" 为空（0 字节），已拒绝导入`);
    }
    const low = file.name.toLowerCase();
    let tympText = '';
    let log = '';
    if (low.endsWith('.tymp') || low.endsWith('.txt')) {
      const dec = decodeTextBuffer(buf);
      tympText = dec.text;
      log = dec.note;
    } else if (low.endsWith('.musicxml') || low.endsWith('.xml')) {
      tympText = await wasmCore.importMusicXML(decodeTextBuffer(buf).text, parts);
      log = '离线 WASM musicxml2tymp 导入成功';
    } else if (low.endsWith('.mxl')) {
      const xml = extractMxlToXml(buf);
      tympText = await wasmCore.importMusicXML(xml, parts);
      log = '离线 fflate + WASM MXL 导入成功';
    } else {
      throw makeOfflineErr(`导入 ${file.name}（.mid / .mscz 转码）`);
    }
    const base = targetPath.trim() || file.name.replace(/\.[^.]+$/, '') + '.tymp';
    const norm = normalizeRelPath(base.toLowerCase().endsWith('.tymp') ? base : `${base}.tymp`);
    const saved = await localWorkspace.writeFile(norm, tympText, 'import', true);
    const meta = await localWorkspace.readMeta(norm);
    const ast = await wasmCore.parseAST(tympText, false);
    return {
      file: { path: norm, content: tympText, sha256: saved.sha256, meta, ast },
      log,
    };
  }

  public async sv2Instances(): Promise<never> {
    throw makeOfflineErr('SV2 实时推轨（可先离线导出 .svp 后分享到电脑）');
  }
  public async sv2Prepare(): Promise<never> {
    throw makeOfflineErr('SV2 实时推轨');
  }
  public async sv2Confirm(): Promise<never> {
    throw makeOfflineErr('SV2 实时推轨');
  }
  public async aiStatus() {
    return {
      status: { hasAgy: false, agyPath: '', allowAiFullAccess: false },
      elevated: false,
      elevatedUntil: '',
    };
  }
  public async aiModels() {
    return { models: [], defaultModel: '', lastUsedModel: '', error: '当前处于离线模式，未连接服务端 agy CLI' };
  }
  public async aiElevate(): Promise<never> {
    throw makeOfflineErr('AI 权限提升');
  }
  public async aiChat(): Promise<never> {
    throw makeOfflineErr('Antigravity AI 编排');
  }
  public async aiKill() {
    return { killed: false };
  }
  public async aiAcceptProposal(): Promise<never> {
    throw makeOfflineErr('AI 补丁审批');
  }
  public async aiRejectProposal(): Promise<never> {
    throw makeOfflineErr('AI 补丁审批');
  }
  public async aiRollbackTurn(): Promise<never> {
    throw makeOfflineErr('AI 回滚');
  }
  public subscribeEvents() {
    return () => {};
  }
}
