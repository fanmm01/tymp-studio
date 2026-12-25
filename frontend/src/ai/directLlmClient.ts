/**
 * Direct client-side BYOK Multi-LLM client for Mobile APK / Web PWA / Offline & Desktop.
 * Supports OpenAI-compatible (OpenAI, DeepSeek, Ollama, OpenRouter, custom relays),
 * Google Gemini, and Anthropic Claude — calling the user's own API key directly without
 * requiring a server `agy` installation or invite code.
 */
import type { AstResponse, PatchProposal } from '../api/types';
import { api } from '../api/client';
import { auditScoreTheory } from '../editor/scoreAudit';

export type ByokProviderKind = 'deepseek' | 'openai' | 'gemini' | 'anthropic' | 'ollama' | 'custom';

export interface ByokLocalConfig {
  enabled: boolean;
  provider: ByokProviderKind;
  baseUrl: string;
  model: string;
  apiKey: string;
}

export interface ByokPresetInfo {
  provider: ByokProviderKind;
  label: string;
  defaultBaseUrl: string;
  defaultModel: string;
  requiresKey: boolean;
}

export const BYOK_PRESETS: readonly ByokPresetInfo[] = [
  { provider: 'deepseek', label: 'DeepSeek', defaultBaseUrl: 'https://api.deepseek.com/v1', defaultModel: 'deepseek-chat', requiresKey: true },
  { provider: 'openai', label: 'OpenAI', defaultBaseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o-mini', requiresKey: true },
  { provider: 'gemini', label: 'Google Gemini', defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta', defaultModel: 'gemini-2.5-flash', requiresKey: true },
  { provider: 'anthropic', label: 'Anthropic Claude', defaultBaseUrl: 'https://api.anthropic.com/v1', defaultModel: 'claude-3-7-sonnet-latest', requiresKey: true },
  { provider: 'ollama', label: '本地 Ollama', defaultBaseUrl: 'http://127.0.0.1:11434/v1', defaultModel: 'qwen2.5:14b', requiresKey: false },
  { provider: 'custom', label: '自定义 OpenAI 兼容中转', defaultBaseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o', requiresKey: true },
];

const STORAGE_KEY = 'tymp-byok-config-v1';

export function loadByokLocalConfig(): ByokLocalConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<ByokLocalConfig>;
      return {
        enabled: Boolean(parsed.enabled),
        provider: parsed.provider || 'deepseek',
        baseUrl: parsed.baseUrl || 'https://api.deepseek.com/v1',
        model: parsed.model || 'deepseek-chat',
        apiKey: parsed.apiKey || '',
      };
    }
  } catch {
    /* ignore */
  }
  return {
    enabled: false,
    provider: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    apiKey: '',
  };
}

export function saveByokLocalConfig(cfg: ByokLocalConfig): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
  } catch {
    /* ignore */
  }
}

function isPrivateOrLoopbackHost(rawHost: string): boolean {
  const h = rawHost.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1') return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!ipv4) return false;
  const [a, b, c, d] = ipv4.slice(1).map((x) => Number(x));
  if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false;
  if (a === 127 || a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

export function validateByokUrl(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol === 'https:') return u.hostname ? null : '请输入合法的 API Base URL';
    if (u.protocol === 'http:') {
      if (isPrivateOrLoopbackHost(u.hostname)) {
        return null;
      }
      return '非本机/局域网地址必须使用 https:// 协议';
    }
    return '仅支持 https://（或本机/局域网 Ollama http://）接口地址';
  } catch {
    return '请输入合法的 API Base URL';
  }
}

export interface DirectLlmTurnResult {
  replyText: string;
  model: string;
  proposal?: PatchProposal;
  auditSummary?: string;
}

/** Extracts the LAST fenced `.tymp` code block from an assistant reply when the LLM proposes a score edit. */
export function extractProposedTympFromReply(reply: string): string | null {
  const re = /```(?:tymp|score)?\s*\r?\n([\s\S]*?)\r?\n```/gi;
  let lastValid: string | null = null;
  let m: RegExpExecArray | null;
  while ((m = re.exec(reply)) !== null) {
    const candidate = m[1].trim();
    if (candidate.includes('||') && candidate.includes('{')) {
      lastValid = candidate;
    }
  }
  return lastValid;
}

async function callUpstreamLlm(
  cfg: ByokLocalConfig,
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
  signal?: AbortSignal
): Promise<{ text: string; model: string }> {
  const urlErr = validateByokUrl(cfg.baseUrl);
  if (urlErr) throw new Error(urlErr);
  const base = cfg.baseUrl.trim().replace(/\/+$/, '');
  const key = cfg.apiKey.trim();
  if (cfg.provider !== 'ollama' && !key) {
    throw new Error('请先在「自带 API Key (BYOK)」弹窗中填写 API Key');
  }

  if (cfg.provider === 'gemini') {
    const endpoint = `${base}/models/${encodeURIComponent(cfg.model.trim())}:generateContent`;
    const sys = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    const contents = messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      }));
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        contents,
        ...(sys ? { systemInstruction: { parts: [{ text: sys }] } } : {}),
        generationConfig: { maxOutputTokens: 4096, temperature: 0.4 },
      }),
      signal,
    });
    const raw = await res.text();
    if (!res.ok) throw new Error(`Gemini API HTTP ${res.status}: ${raw.slice(0, 220)}`);
    const data = JSON.parse(raw) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
    const text = (data.candidates?.[0]?.content?.parts ?? []).map((p) => p.text || '').join('');
    if (!text) throw new Error('Gemini API 返回空内容');
    return { text, model: cfg.model.trim() };
  }

  if (cfg.provider === 'anthropic') {
    const endpoint = `${base}/messages`;
    const sys = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    const msgs = messages.filter((m) => m.role !== 'system').map((m) => ({ role: m.role, content: m.content }));
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({ model: cfg.model.trim(), max_tokens: 4096, system: sys || undefined, messages: msgs }),
      signal,
    });
    const raw = await res.text();
    if (!res.ok) throw new Error(`Anthropic API HTTP ${res.status}: ${raw.slice(0, 220)}`);
    const data = JSON.parse(raw) as { model?: string; content?: Array<{ type?: string; text?: string }> };
    const text = (data.content ?? []).filter((b) => b.type === 'text').map((b) => b.text || '').join('');
    if (!text) throw new Error('Anthropic API 返回空内容');
    return { text, model: data.model || cfg.model.trim() };
  }

  // OpenAI-compatible (OpenAI / DeepSeek / Ollama / Custom)
  const endpoint = `${base}/chat/completions`;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (key) headers.Authorization = `Bearer ${key}`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: cfg.model.trim(),
      messages,
      max_tokens: 4096,
      temperature: 0.4,
    }),
    signal,
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(`LLM API HTTP ${res.status}: ${raw.slice(0, 220)}`);
  const data = JSON.parse(raw) as { model?: string; choices?: Array<{ message?: { content?: string } }> };
  const text = data.choices?.[0]?.message?.content ?? '';
  if (!text) throw new Error('模型返回空内容');
  return { text, model: data.model || cfg.model.trim() };
}

export async function testByokConnection(cfg: ByokLocalConfig): Promise<{ ok: boolean; model: string; reply: string }> {
  const res = await callUpstreamLlm(cfg, [
    { role: 'user', content: 'Reply with OK only.' },
  ]);
  return { ok: true, model: res.model, reply: res.text.trim().slice(0, 40) };
}

/**
 * Runs a full BYOK AI arranging turn directly from the client (Mobile / PWA / Desktop),
 * injecting music-theory self-audit + `@Selection` context and validating any proposed `.tymp`
 * edit through the local C99/WASM parser so the user gets full visual Diff + Hunk Approval.
 */
export async function runDirectByokTurn(opts: {
  cfg: ByokLocalConfig;
  filePath: string;
  currentText: string;
  currentAst: AstResponse | null;
  prompt: string;
  selectionNote?: string;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  signal?: AbortSignal;
}): Promise<DirectLlmTurnResult> {
  const audit = auditScoreTheory(opts.currentAst, { checkCantonese: false });
  const isTruncated = opts.currentText.length > 18000;
  const scoreSnippet = isTruncated
    ? opts.currentText.slice(0, 18000) + '\n// ... (已截断超长乐谱尾部，请勿输出被截断的不完整 ```tymp 替换块)'
    : opts.currentText;

  const sysPrompt = [
    '你是 Tymp Studio 内置的资深编曲与 .tymp 简谱网格专家。',
    '核心规则：每个小节列数严格守恒（4/4 每小节 16 列，1 列 = 十六分音符）；声部行使用 `声部名 ||音符列`；升降与八度用附加行或后缀；不要破坏已有歌词与拍号。',
    '如果你要修改乐谱，请在回复末尾附上一个完整的 ```tymp ... ``` 代码块（包含完整可解析的 .tymp 文本），以便用户直接可视化 Diff、A/B 试听与按块局部审批。若用户仅要求分析/审校，则无需输出代码块。',
  ].join('\n');

  const userContext = [
    `当前文件：${opts.filePath || 'untitled.tymp'}`,
    opts.selectionNote ? `用户聚焦选区（@Selection）：${opts.selectionNote}` : '',
    `乐理自检摘要：${audit.summary}`,
    audit.issues.length > 0
      ? '自检问题摘录：\n' + audit.issues.slice(0, 8).map((x) => `- [L${x.line} M${x.measure}] ${x.message}`).join('\n')
      : '',
    '当前 .tymp 原文：\n```tymp\n' + scoreSnippet + '\n```',
    `用户指令：${opts.prompt}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    { role: 'system', content: sysPrompt },
    ...(opts.history ?? []).slice(-6),
    { role: 'user', content: userContext },
  ];

  const llmRes = await callUpstreamLlm(opts.cfg, messages, opts.signal);
  const proposedText = extractProposedTympFromReply(llmRes.text);
  let proposal: PatchProposal | undefined;

  if (proposedText && proposedText.trim() !== opts.currentText.trim()) {
    try {
      const previewAst = await api.parseAST(proposedText);
      proposal = {
        id: `byok-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        turnId: `byok-turn-${Date.now()}`,
        source: 'local',
        filePath: opts.filePath,
        explanation: `BYOK (${llmRes.model}) 提议的乐谱修改（已通过本地解析校验）`,
        originalText: opts.currentText,
        proposedText,
        originalAst: opts.currentAst ?? undefined,
        previewAst,
        status: 'pending',
        createdAt: new Date().toISOString(),
      };
    } catch {
      // Keep reply text even if fenced block wasn't a complete valid score
    }
  }

  return {
    replyText: llmRes.text,
    model: llmRes.model,
    proposal,
    auditSummary: audit.summary,
  };
}
