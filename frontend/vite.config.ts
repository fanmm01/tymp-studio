import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Injects the complete production precache manifest (HTML shell, manifest, icons,
 * AudioWorklet processor, C99 WASM, AND all hashed JS/CSS/Worker chunks under `assets/`)
 * with a deterministic content hash into `dist/sw.js` so offline cold start works
 * immediately after initial SW installation without ever serving a blank screen.
 */
function tympSwPrecachePlugin(): Plugin {
  let outDir = 'dist';
  return {
    name: 'tymp-sw-precache',
    apply: 'build',
    configResolved(cfg) {
      outDir = path.resolve(cfg.root, cfg.build.outDir);
    },
    closeBundle() {
      const swPath = path.join(outDir, 'sw.js');
      if (!fs.existsSync(swPath)) return;

      const collected: string[] = [];
      const hash = createHash('sha256');
      const walk = (dir: string) => {
        const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
        for (const ent of entries) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            walk(full);
            continue;
          }
          const rel = path.relative(outDir, full).replace(/\\/g, '/');
          if (rel === 'sw.js' || rel.endsWith('.map')) continue;
          if (
            rel === 'index.html' ||
            rel === 'manifest.webmanifest' ||
            rel === 'spessasynth_processor.min.js' ||
            rel.startsWith('assets/') ||
            rel.startsWith('wasm/') ||
            rel.startsWith('icons/')
          ) {
            collected.push('/' + rel);
            hash.update(rel);
            hash.update(fs.readFileSync(full));
          }
        }
      };
      walk(outDir);

      const urls = ['/', ...collected];
      const version = hash.digest('hex').slice(0, 12);
      const cacheName = `tymp-studio-shell-${version}`;

      const tpl = fs.readFileSync(swPath, 'utf8');
      const replaced = tpl
        .replace("'__TYMP_SW_CACHE_NAME__'", JSON.stringify(cacheName))
        .replace(/\/\* __TYMP_SW_PRECACHE_URLS__ \*\/ \[[\s\S]*?\];/, `${JSON.stringify(urls, null, 2)};`);
      fs.writeFileSync(swPath, replaced, 'utf8');
    },
  };
}

export default defineConfig({
  plugins: [react(), tympSwPrecachePlugin()],
  server: {
    port: 27173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:27880',
        ws: true,
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
  },
});
