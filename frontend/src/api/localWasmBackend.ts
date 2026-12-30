/**
 * Pure offline StudioBackend powered by:
 *   - Pure ISO C99 `tymp-core.wasm` inside `tympCore.worker.ts` (zero `exec()`, Decision D5 `.svp` v196)
 *   - `LocalWorkspaceStore` (Capacitor `Documents/TympStudio` -> OPFS -> IndexedDB)
 *   - Pure TS `renderJianpuSVG` & `buildSmfFromAst`
 *   - `fflate` for `.mxl` compressed MusicXML decompression
 */
import { unzipSync, zipSync } from 'fflate';
import { renderJianpuSVG } from '../export/jianpuSvg';
import { buildSmfFromAst } from '../export/smfBuilder';
import { APP_BUNDLE_VERSION } from '../platform/appUpdater';
import { convertSvpBytesToTymp, parsePartsOption, type SvpImportOptions } from '../import/svpToTymp';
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

function decodeXmlEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (full, ent: string) => {
    switch (ent) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      default: {
        const cp = ent.startsWith('#x')
          ? parseInt(ent.slice(2), 16)
          : parseInt(ent.slice(1), 10);
        if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) {
          return String.fromCodePoint(cp);
        }
        return full;
      }
    }
  });
}

function parseContainerRootPath(cxmlRaw: string): string {
  const cxml = cxmlRaw.replace(/^\uFEFF/, '').trim();
  if (!cxml) {
    throw new Error('MXL 容器文件 META-INF/container.xml 为空');
  }
  const candidates: Array<{ fullPath: string; mediaType: string }> = [];

  if (typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(cxml, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length > 0) {
      throw new Error('MXL 容器 META-INF/container.xml XML 格式无效，无法确定根谱路径');
    }
    const nodes = [...doc.getElementsByTagName('*')].filter(
      (el) => (el.localName || el.tagName.replace(/^[^:]+:/, '')).toLowerCase() === 'rootfile'
    );
    for (const el of nodes) {
      const fp = (el.getAttribute('full-path') || '').trim();
      const mt = (el.getAttribute('media-type') || '').trim().toLowerCase();
      if (fp) candidates.push({ fullPath: fp, mediaType: mt });
    }
  } else {
    // Strip XML comments & processing instructions before strict attribute tokenization
    const stripped = cxml.replace(/<!--[\s\S]*?-->/g, '').replace(/<\?[\s\S]*?\?>/g, '');
    if (!/<(?:[a-zA-Z_][\w.-]*:)?container\b/i.test(stripped) || !/<\/(?:[a-zA-Z_][\w.-]*:)?container\s*>/i.test(stripped)) {
      throw new Error('MXL 容器 META-INF/container.xml XML 结构不完整，无法确定根谱路径');
    }
    const tagRe = /<(?:[a-zA-Z_][\w.-]*:)?rootfile\b([^>]*?)\/?>/gi;
    let tm: RegExpExecArray | null;
    while ((tm = tagRe.exec(stripped)) !== null) {
      const attrs = tm[1] || '';
      let fp = '';
      let mt = '';
      const attrRe = /([a-zA-Z_][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
      let am: RegExpExecArray | null;
      while ((am = attrRe.exec(attrs)) !== null) {
        const key = am[1].toLowerCase();
        const val = decodeXmlEntities(am[2] !== undefined ? am[2] : (am[3] ?? '')).trim();
        if (key === 'full-path') fp = val;
        else if (key === 'media-type') mt = val.toLowerCase();
      }
      if (fp) candidates.push({ fullPath: fp, mediaType: mt });
    }
  }

  if (candidates.length === 0) {
    throw new Error('MXL 容器 META-INF/container.xml 缺少有效的 rootfile full-path 声明');
  }
  const preferred =
    candidates.find((c) => !c.mediaType || c.mediaType.includes('musicxml')) ??
    candidates.find((c) => c.mediaType.includes('xml')) ??
    candidates[0];
  return preferred.fullPath;
}

/** Resolves root MusicXML inside a `.mxl` archive using `META-INF/container.xml` per MXL spec. */
export function extractMxlToXml(bytes: Uint8Array): string {
  const entries = unzipSync(bytes);
  const byNorm = new Map<string, Uint8Array>();
  let containerBytes: Uint8Array | undefined;
  for (const [name, data] of Object.entries(entries)) {
    const norm = name.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
    if (norm.split('/').includes('..')) continue;
    byNorm.set(norm, data);
    if (norm.toLowerCase() === 'meta-inf/container.xml') {
      containerBytes = data;
    }
  }
  if (containerBytes) {
    const cxml = decodeTextBuffer(containerBytes).text;
    const declared = parseContainerRootPath(cxml);
    const target = declared.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
    if (!target || target.split('/').includes('..')) {
      throw new Error(`MXL 容器声明了非法的根谱路径: "${declared}"`);
    }
    const hit = byNorm.get(target);
    if (!hit || hit.byteLength === 0) {
      throw new Error(`MXL 容器声明的根谱文件 "${target}" 在归档中不存在或为空`);
    }
    return decodeTextBuffer(hit).text;
  }
  for (const [k, v] of byNorm.entries()) {
    const low = k.toLowerCase();
    if (low.startsWith('meta-inf/')) continue;
    if ((low.endsWith('.musicxml') || low.endsWith('.xml')) && v.byteLength > 0) {
      return decodeTextBuffer(v).text;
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
    return { ok: true, expiresAt: new Date(Date.now() + 86400_000).toISOString(), role: 'local' as const, aiAccess: true };
  }

  public async loginAccount(): Promise<never> {
    throw makeOfflineErr('账号登录');
  }

  public async registerAccount(): Promise<never> {
    throw makeOfflineErr('账号注册');
  }

  public async redeemInviteCode(): Promise<never> {
    throw makeOfflineErr('兑换 AI 邀请码');
  }

  public async logout() {
    return { ok: true };
  }

  public async systemInfo(): Promise<SystemInfo> {
    const saf = await localWorkspace.initSafWorkspace();
    return {
      version: APP_BUNDLE_VERSION,
      mode: 'web',
      workspaceRoot: saf ? `saf://${saf.displayName}` : 'local://TympStudio',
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

  public async listFiles(dir = '', scopeKey?: string) {
    return localWorkspace.listFiles(dir, scopeKey);
  }

  public async openFile(path: string, scopeKey?: string): Promise<FileReadResult> {
    const rec = await localWorkspace.readFile(path, scopeKey);
    if (!rec) {
      const err = new Error(`未找到本地文件: ${path}`) as ApiError;
      err.status = 404;
      throw err;
    }
    const meta = await localWorkspace.readMeta(rec.path, scopeKey);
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
    opts?: { expectedSha256?: string; workspaceRoot?: string; force?: boolean },
    scopeKey?: string
  ) {
    const res = await localWorkspace.writeFile(path, content, reason, true, scopeKey,
      opts?.force ? undefined : opts?.expectedSha256);
    return { ok: true, sha256: res.sha256 };
  }

  public async deleteFile(path: string, _opts?: { expectedSha256?: string; workspaceRoot?: string }, scopeKey?: string) {
    await localWorkspace.deleteFile(path, scopeKey);
    return { ok: true };
  }

  public async createScore(path: string, spec: Record<string, unknown>, scopeKey?: string): Promise<FileReadResult> {
    let norm = normalizeRelPath(path);
    if (!norm.toLowerCase().endsWith('.tymp')) norm += '.tymp';
    const existing = await localWorkspace.readFile(norm, scopeKey);
    if (existing) {
      const err = new Error(`文件已存在: ${norm}`) as ApiError;
      err.status = 409;
      err.code = 'file_exists';
      throw err;
    }
    const content = generateNewScoreText(spec);
    const saved = await localWorkspace.writeFile(norm, content, 'new', false, scopeKey);
    const ast = await wasmCore.parseAST(content, false);
    return { path: norm, content, sha256: saved.sha256, meta: { version: 1 }, ast };
  }

  public async saveMeta(path: string, meta: ProjectMeta, _opts?: { workspaceRoot?: string; keepalive?: boolean }, scopeKey?: string) {
    await localWorkspace.writeMeta(path, meta, scopeKey);
    return { ok: true };
  }

  public async listSnapshots(path: string, scopeKey?: string) {
    return localWorkspace.listSnapshots(path, scopeKey);
  }

  public async readSnapshot(path: string, snapId: string, scopeKey?: string) {
    return localWorkspace.readSnapshot(path, snapId, scopeKey);
  }

  public async restoreSnapshot(path: string, snapId: string, scopeKey?: string): Promise<FileReadResult> {
    const r = await localWorkspace.restoreSnapshot(path, snapId, scopeKey);
    const meta = await localWorkspace.readMeta(path, scopeKey);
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

  /** Builds raw export bytes offline for all formats supported without MuseScore 4 (incl. allWorks ZIP). */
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
    const allWorks = Boolean(request.allWorks);

    const isMultiWorkFormat = ['musicxml', 'xml', 'svp', 'mid', 'midi', 'jianpu-svg', 'jianpu-html'].includes(fmt);
    if (allWorks && isMultiWorkFormat) {
      const ast = await wasmCore.parseAST(content, false);
      const works = ast.works ?? [];
      if (works.length > 1) {
        const zipEntries: Record<string, Uint8Array> = {};
        const usedNames = new Set<string>();
        const ext =
          fmt === 'musicxml' || fmt === 'xml'
            ? '.musicxml'
            : fmt === 'svp'
            ? '.svp'
            : fmt === 'mid' || fmt === 'midi'
            ? '.mid'
            : '_jianpu.html';
        for (let wi = 0; wi < works.length; wi++) {
          const rawTitle = (works[wi]?.title || '').trim().replace(/[\\/:*?"<>|]+/g, '_');
          const prefix = String(wi + 1).padStart(2, '0');
          const baseEntry = rawTitle ? `${prefix}_${rawTitle}` : `${prefix}_${stem}_work${wi + 1}`;
          let entryName = `${baseEntry}${ext}`;
          let dup = 2;
          while (usedNames.has(entryName)) {
            entryName = `${baseEntry}_${dup++}${ext}`;
          }
          usedNames.add(entryName);

          if (fmt === 'musicxml' || fmt === 'xml') {
            zipEntries[entryName] = await wasmCore.exportMusicXML(content, {
              noLyrics: Boolean(request.noLyrics),
              dumpExpanded: false,
              workIdx: wi,
            });
          } else if (fmt === 'svp') {
            const svpOpts = (request.svpOpts as Record<string, unknown> | undefined) ?? {};
            zipEntries[entryName] = await wasmCore.exportSVP(content, { ...svpOpts, workIdx: wi });
          } else if (fmt === 'mid' || fmt === 'midi') {
            zipEntries[entryName] = buildSmfFromAst(ast, wi);
          } else {
            const jpOpts = (request.jianpuOpts as Record<string, unknown> | undefined) ?? {};
            const jp = renderJianpuSVG(ast, {
              workIdx: wi,
              measuresPerRow: Number(jpOpts.measuresPerRow) || 4,
              showChords: jpOpts.showChords !== false,
              showLyrics: jpOpts.showLyrics !== false,
              showFretboards: Boolean(jpOpts.showFretboards),
              voiceIndices: Array.isArray(jpOpts.voiceIndices) ? (jpOpts.voiceIndices as number[]) : undefined,
            });
            zipEntries[entryName] = enc.encode(jp.html);
          }
        }
        const zipped = zipSync(zipEntries, { level: 6 });
        const rawZipName = outName || fallbackName || `${stem}_all.zip`;
        const zipName = rawZipName.toLowerCase().endsWith('.zip')
          ? rawZipName
          : rawZipName.replace(/\.[^.]+$/, '') + '.zip';
        return { filename: zipName, bytes: zipped, mime: 'application/zip' };
      }
    }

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
          showFretboards: Boolean(jpOpts.showFretboards),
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
    const savedName = await exportNativeFile(res.filename, res.bytes, res.mime);
    if (!savedName) {
      return {
        ok: false,
        outPath: '',
        log: `已取消导出 ${res.filename}`,
        cancelled: true,
      };
    }
    return {
      ok: true,
      outPath: `exports/${savedName}`,
      log: `离线 WASM 已生成 ${savedName}（${res.bytes.byteLength} 字节）`,
    };
  }

  public async exportDownload(srcPath: string, content: string, request: Record<string, unknown>, fallbackName: string) {
    const res = await this.buildOfflineExportBytes(srcPath, content, request, fallbackName);
    return exportNativeFile(res.filename, res.bytes, res.mime);
  }

  public async exportMusicXMLText(content: string, workIdx = 0): Promise<string> {
    const bytes = await wasmCore.exportMusicXML(content, { workIdx });
    const text = new TextDecoder('utf-8').decode(bytes);
    if (!text.trim().startsWith('<')) {
      throw new Error(text.trim() || '离线 WASM 未返回有效的 MusicXML 文档');
    }
    return text;
  }

  public async importUpload(
    file: File,
    targetPath = '',
    parts = '',
    scopeKeyOrOpts?: string | SvpImportOptions,
    svpOptionsArg?: SvpImportOptions
  ) {
    const scopeKey = typeof scopeKeyOrOpts === 'string' ? scopeKeyOrOpts : undefined;
    const svpOptions = typeof scopeKeyOrOpts === 'object' && scopeKeyOrOpts !== null ? scopeKeyOrOpts : svpOptionsArg;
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
    } else if (low.endsWith('.svp')) {
      const mergedOpts: SvpImportOptions = { ...(svpOptions ?? {}) };
      if ((!mergedOpts.trackIndices || mergedOpts.trackIndices.length === 0) && parts.trim()) {
        mergedOpts.trackIndices = parsePartsOption(parts);
      }
      const res = convertSvpBytesToTymp(buf, file.name, mergedOpts);
      tympText = res.tympText;
      log = res.log;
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
    const base =
      targetPath.trim() ||
      (svpOptions?.targetPath ?? '').trim() ||
      file.name.replace(/\.[^.]+$/, '') + '.tymp';
    const norm = normalizeRelPath(base.toLowerCase().endsWith('.tymp') ? base : `${base}.tymp`);
    const saved = await localWorkspace.writeFile(norm, tympText, 'import', true, scopeKey);
    const meta = await localWorkspace.readMeta(norm, scopeKey);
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
  public async aiGetArtifact(): Promise<never> {
    throw makeOfflineErr('AI 方案预览');
  }
  public async aiOpenArtifactExternal(): Promise<never> {
    throw makeOfflineErr('外部打开 AI 方案');
  }
  public subscribeEvents() {
    return () => {};
  }
}
