import React, { useState } from 'react';
import { CheckCircle2, KeyRound, Plug, Trash2 } from 'lucide-react';
import {
  BYOK_PRESETS,
  loadByokLocalConfig,
  saveByokLocalConfig,
  testByokConnection,
  validateByokUrl,
  type ByokLocalConfig,
  type ByokProviderKind,
} from '../../ai/directLlmClient';
import { useStudioStore } from '../../store/studioStore';
import { ModalShell } from './ModalShell';

export const ByokAiModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const showToast = useStudioStore((s) => s.showToast);
  const setByokEnabled = useStudioStore((s) => s.setByokEnabled);

  const [cfg, setCfg] = useState<ByokLocalConfig>(() => loadByokLocalConfig());
  const [testing, setTesting] = useState(false);
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const selectPreset = (provider: ByokProviderKind) => {
    const p = BYOK_PRESETS.find((x) => x.provider === provider);
    if (!p) return;
    setCfg((prev) => ({
      ...prev,
      provider,
      baseUrl: p.defaultBaseUrl,
      model: p.defaultModel,
    }));
    setTestMsg(null);
  };

  const handleSave = () => {
    const err = validateByokUrl(cfg.baseUrl);
    if (err) {
      showToast(err, 'danger');
      return;
    }
    saveByokLocalConfig(cfg);
    setByokEnabled(cfg.enabled);
    showToast(cfg.enabled ? `已启用自带 API Key (${cfg.model})` : '已保存 BYOK 配置（当前未启用）', 'success');
    onClose();
  };

  const handleTest = async () => {
    setTesting(true);
    setTestMsg(null);
    try {
      const r = await testByokConnection(cfg);
      setTestMsg({ ok: true, text: `连接成功 (${r.model}) · 响应: ${r.reply}` });
    } catch (ex) {
      setTestMsg({ ok: false, text: ex instanceof Error ? ex.message : String(ex) });
    } finally {
      setTesting(false);
    }
  };

  const handleClearKey = () => {
    const next = { ...cfg, apiKey: '', enabled: false };
    setCfg(next);
    saveByokLocalConfig(next);
    setByokEnabled(false);
    setTestMsg(null);
    showToast('已清除本机保存的 API Key', 'info');
  };

  return (
    <ModalShell
      title={
        <>
          <KeyRound size={15} /> 多模型 AI · 自带 API Key (BYOK)
        </>
      }
      onClose={onClose}
      width={560}
      footer={
        <>
          <button className="btn btn-sm btn-ghost-border" onClick={handleClearKey} title="清除本地 Key">
            <Trash2 size={12} /> 清除 Key
          </button>
          <button className="btn btn-sm btn-ghost-border" onClick={() => void handleTest()} disabled={testing}>
            <Plug size={12} /> {testing ? '测试中…' : '测试连接'}
          </button>
          <button className="btn btn-sm btn-primary" onClick={handleSave}>
            保存并应用
          </button>
        </>
      }
    >
      <div style={{ display: 'grid', gap: 12, fontSize: 12.5 }}>
        <div style={{ padding: '8px 10px', borderRadius: 8, background: 'var(--bg-input)', color: 'var(--text-secondary)', lineHeight: 1.55 }}>
          启用 BYOK 后，桌面端、Web 端与 Android 手机端均可<strong>直连你自己的大模型 API Key</strong>（无需服务器邀请码或本机安装 <code>agy</code>），并自动附带乐理自检与可视化按块 Diff 审批。密钥仅保存在当前设备本地，绝不上传至 Tymp 服务器。
        </div>

        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600 }}>
          <input
            type="checkbox"
            checked={cfg.enabled}
            onChange={(e) => setCfg((c) => ({ ...c, enabled: e.target.checked }))}
          />
          <span>在 AI 助手中优先使用自带 API Key (BYOK) 通道</span>
        </label>

        <div>
          <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 5 }}>快速选择模型厂商预设</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
            {BYOK_PRESETS.map((p) => (
              <button
                key={p.provider}
                type="button"
                className={`btn btn-sm ${cfg.provider === p.provider ? 'btn-active' : 'btn-ghost-border'}`}
                onClick={() => selectPreset(p.provider)}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>

        <label style={{ display: 'grid', gap: 4 }}>
          <span>API Base URL</span>
          <input
            type="url"
            className="input-sm"
            value={cfg.baseUrl}
            onChange={(e) => setCfg((c) => ({ ...c, baseUrl: e.target.value }))}
            placeholder="https://api.deepseek.com/v1"
          />
        </label>

        <label style={{ display: 'grid', gap: 4 }}>
          <span>模型 ID (Model)</span>
          <input
            type="text"
            className="input-sm"
            value={cfg.model}
            onChange={(e) => setCfg((c) => ({ ...c, model: e.target.value }))}
            placeholder="deepseek-chat / gpt-4o / gemini-2.5-flash / qwen2.5:14b"
          />
        </label>

        <label style={{ display: 'grid', gap: 4 }}>
          <span>API Key {cfg.provider === 'ollama' ? '（本地 Ollama 可留空）' : '（仅存本机）'}</span>
          <input
            type="password"
            className="input-sm"
            autoComplete="off"
            value={cfg.apiKey}
            onChange={(e) => setCfg((c) => ({ ...c, apiKey: e.target.value }))}
            placeholder={cfg.provider === 'ollama' ? '可选' : 'sk-... / AIza...'}
          />
        </label>

        {testMsg && (
          <div
            style={{
              padding: '7px 10px',
              borderRadius: 7,
              background: testMsg.ok ? 'rgba(16,185,129,0.12)' : 'var(--danger-soft)',
              color: testMsg.ok ? 'var(--success)' : 'var(--danger)',
              display: 'flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            {testMsg.ok && <CheckCircle2 size={14} />}
            <span>{testMsg.text}</span>
          </div>
        )}
      </div>
    </ModalShell>
  );
};

export default ByokAiModal;
