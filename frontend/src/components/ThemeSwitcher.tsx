import React from 'react';
import { Check, MonitorSmartphone, Moon, Palette, Sun, X } from 'lucide-react';
import {
  DARK_PRESETS,
  LIGHT_PRESETS,
  type ThemeMode,
  type ThemePresetMeta,
} from '../themes/themeCatalog';
import { useStudioStore } from '../store/studioStore';
import { hapticTap } from '../platform/mobileBridge';

const SwatchCard: React.FC<{
  preset: ThemePresetMeta;
  active: boolean;
  selectedForMode: boolean;
  compact?: boolean;
  onSelect: () => void;
}> = ({ preset, active, selectedForMode, compact, onSelect }) => (
  <button
    type="button"
    className={`theme-swatch-card ${active ? 'active' : ''}`}
    onClick={onSelect}
    data-testid={`theme-preset-${preset.id}`}
    aria-pressed={active}
    title={`${preset.name} — ${preset.subtitle}`}
    style={compact ? { padding: '5px 5px', gap: 3 } : undefined}
  >
    <div
      className="theme-swatch-preview"
      style={{
        height: compact ? 18 : 26,
        background: `linear-gradient(125deg, ${preset.frameColor} 0%, ${preset.canvasColor} 58%, ${preset.panelColor} 100%)`,
      }}
    >
      <span
        style={{
          fontFamily: 'var(--font-mono)',
          fontSize: compact ? 9 : 10,
          fontWeight: 800,
          color: preset.textColor,
          letterSpacing: '0.02em',
        }}
      >
        1·3·5
      </span>
      <span
        style={{
          width: compact ? 10 : 12,
          height: compact ? 10 : 12,
          borderRadius: '50%',
          background: preset.accentColor,
          boxShadow: '0 0 0 1.5px rgba(255,255,255,0.45)',
          flexShrink: 0,
        }}
      />
    </div>
    <div className="theme-swatch-name" style={compact ? { fontSize: 10.5 } : undefined}>
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{preset.name}</span>
      {active ? (
        <Check size={11} color="var(--accent)" strokeWidth={3} style={{ flexShrink: 0 }} />
      ) : selectedForMode ? (
        <span style={{ fontSize: 8.5, color: 'var(--text-muted)', flexShrink: 0 }}>默认</span>
      ) : null}
    </div>
    {!compact && <div className="theme-swatch-sub">{preset.subtitle}</div>}
  </button>
);

export const ThemeSwitcherPanel: React.FC<{ compact?: boolean }> = ({ compact = false }) => {
  const theme = useStudioStore((s) => s.theme);
  const themeMode = useStudioStore((s) => s.themeMode);
  const themePreset = useStudioStore((s) => s.themePreset);
  const lightThemePreset = useStudioStore((s) => s.lightThemePreset);
  const darkThemePreset = useStudioStore((s) => s.darkThemePreset);
  const setThemeMode = useStudioStore((s) => s.setThemeMode);
  const setThemePreset = useStudioStore((s) => s.setThemePreset);

  const modes: Array<{ id: ThemeMode; label: string; icon: React.ReactNode }> = [
    { id: 'light', label: '日间', icon: <Sun size={13} /> },
    { id: 'dark', label: '夜间', icon: <Moon size={13} /> },
    { id: 'system', label: '跟随系统', icon: <MonitorSmartphone size={13} /> },
  ];

  const handleMode = (m: ThemeMode) => {
    hapticTap('light');
    setThemeMode(m);
  };

  const handlePreset = (preset: ThemePresetMeta) => {
    hapticTap('light');
    setThemePreset(preset.id);
  };

  return (
    <div className="theme-panel-card" data-testid="theme-switcher-panel">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11.5, fontWeight: 700, color: 'var(--text-secondary)' }}>
          <Palette size={13} color="var(--accent)" />
          外观与日间模式
        </span>
        <span style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
          当前：{theme === 'light' ? '☀ 日间' : '🌙 夜间'}
          {themeMode === 'system' ? '（自动）' : ''}
        </span>
      </div>

      <div className="theme-seg" role="radiogroup" aria-label="外观模式">
        {modes.map((m) => (
          <button
            key={m.id}
            type="button"
            role="radio"
            aria-checked={themeMode === m.id}
            data-testid={`theme-mode-${m.id}`}
            className={`theme-seg-btn ${themeMode === m.id ? 'active' : ''}`}
            onClick={() => handleMode(m.id)}
          >
            {m.icon}
            <span>{m.label}</span>
          </button>
        ))}
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: compact ? 5 : 8 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 4 }}>
            <Sun size={11} /> 日间主题
          </div>
          <div className="theme-swatch-grid">
            {LIGHT_PRESETS.map((p) => (
              <SwatchCard
                key={p.id}
                preset={p}
                compact={compact}
                active={theme === 'light' && themePreset === p.id}
                selectedForMode={lightThemePreset === p.id}
                onSelect={() => handlePreset(p)}
              />
            ))}
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 4 }}>
            <Moon size={11} /> 夜间主题
          </div>
          <div className="theme-swatch-grid">
            {DARK_PRESETS.map((p) => (
              <SwatchCard
                key={p.id}
                preset={p}
                compact={compact}
                active={theme === 'dark' && themePreset === p.id}
                selectedForMode={darkThemePreset === p.id}
                onSelect={() => handlePreset(p)}
              />
            ))}
          </div>
        </div>
      </div>

      {!compact && (
        <div style={{ fontSize: 11, color: 'var(--text-muted)', lineHeight: 1.45 }}>
          选择「跟随系统」时，将自动随 Android / 系统深浅色在您指定的日间与夜间配色之间切换，并同步状态栏与底部手势栏颜色。
        </div>
      )}
    </div>
  );
};

export const ThemeModal: React.FC<{ onClose: () => void }> = ({ onClose }) => (
  <div className="modal-backdrop" onMouseDown={onClose}>
    <div className="modal-card" style={{ width: 'min(480px, 94vw)' }} onMouseDown={(e) => e.stopPropagation()}>
      <div className="modal-header">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
          <Palette size={15} color="var(--accent)" />
          主题与日间模式
        </span>
        <button type="button" className="btn btn-icon btn-sm" onClick={onClose} aria-label="关闭主题设置">
          <X size={15} />
        </button>
      </div>
      <div className="modal-body">
        <ThemeSwitcherPanel />
      </div>
      <div className="modal-footer">
        <button type="button" className="btn btn-primary" onClick={onClose}>
          完成
        </button>
      </div>
    </div>
  </div>
);
