import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CrashRecoveryPanel } from '../components/CrashRecoveryPanel';
import { useStudioStore } from '../store/studioStore';

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === '__tests__' || ent.name === 'node_modules') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkTsFiles(full, out);
    else if (ent.isFile() && /\.(ts|tsx)$/.test(ent.name)) out.push(full);
  }
  return out;
}

describe('React Error #185 prevention: Zustand v5 selector snapshot stability & CrashRecoveryPanel isolation', () => {
  it('guarantees zero unstable useStudioStore / useSyncExternalStore selectors across frontend/src', () => {
    const srcRoot = path.resolve(process.cwd(), 'src');
    const files = walkTsFiles(srcRoot);
    const violations: string[] = [];

    const unstablePatterns = [
      /\?\?\s*\[\s*\]/,
      /\?\?\s*\{\s*\}/,
      /\|\|\s*\[\s*\]/,
      /\|\|\s*\{\s*\}/,
      /\.filter\s*\(/,
      /\.map\s*\(/,
      /\.slice\s*\(/,
      /Object\.(keys|values|entries)\s*\(/,
      /=>\s*\(\s*\{/,
      /=>\s*\[/,
      /\.\.\./,
    ];

    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      const re = /\buseStudioStore\s*\(/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        let depth = 0;
        let end = m.index;
        for (let i = m.index + m[0].length - 1; i < text.length; i++) {
          if (text[i] === '(') depth++;
          else if (text[i] === ')') {
            depth--;
            if (depth === 0) {
              end = i + 1;
              break;
            }
          }
        }
        const call = text.slice(m.index, end).replace(/\s+/g, ' ');
        if (unstablePatterns.some((rx) => rx.test(call))) {
          const line = text.slice(0, m.index).split('\n').length;
          violations.push(`${path.relative(srcRoot, file)}:${line}: ${call}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('setLyricEditSession is shallow-equal idempotent so keystrokes never trigger redundant store updates', () => {
    useStudioStore.getState().setLyricEditSession(null);
    let notifications = 0;
    const unsub = useStudioStore.subscribe(() => {
      notifications++;
    });
    try {
      useStudioStore.getState().setLyricEditSession(null);
      expect(notifications).toBe(0);

      useStudioStore.getState().setLyricEditSession({ kind: 'inline', voiceLine: 5 });
      expect(notifications).toBe(1);

      useStudioStore.getState().setLyricEditSession({ kind: 'inline', voiceLine: 5 });
      useStudioStore.getState().setLyricEditSession({ kind: 'inline', voiceLine: 5 });
      expect(notifications).toBe(1);

      useStudioStore.getState().setLyricEditSession({ kind: 'pill', voiceLine: 5 });
      expect(notifications).toBe(2);

      useStudioStore.getState().setLyricEditSession(null);
      expect(notifications).toBe(3);
    } finally {
      unsub();
      useStudioStore.getState().setLyricEditSession(null);
    }
  });

  it('CrashRecoveryPanel stays strictly isolated from studioStore and renders full update controls on fatal React error', () => {
    const panelSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src', 'components', 'CrashRecoveryPanel.tsx'),
      'utf8'
    );
    expect(panelSrc).not.toMatch(/studioStore/);
    expect(panelSrc).not.toMatch(/OctaveGridEditor/);
    expect(panelSrc).not.toMatch(/api\/client/);

    const err = new Error('Minified React error #185; Maximum update depth exceeded');
    const html = renderToStaticMarkup(
      React.createElement(CrashRecoveryPanel, {
        error: err,
        onRecover: () => {},
      })
    );
    expect(html).toContain('data-testid="crash-recovery-panel"');
    expect(html).toContain('data-testid="crash-updater-card"');
    expect(html).toContain('检查更新');
    expect(html).toContain('官方服务器优先');
    expect(html).toContain('Gitee Releases');
    expect(html).toContain('GitHub Releases');
    expect(html).toContain('尝试恢复界面');
    expect(html).toContain('清缓存并重载');
    expect(html).toContain('Minified React error #185');
  });
});
