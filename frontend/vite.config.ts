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
          // Exclude lazy-loaded OSMD 5-line staff chunk from mandatory initial SW precache
          if (rel.includes('osmd')) continue;
          if (
            rel === 'index.html' ||
            rel === 'manifest.webmanifest' ||
            rel === 'spessasynth_processor.min.js' ||
            rel.startsWith('assets/') ||
            rel.startsWith('wasm/') ||
            rel.startsWith('svs/') ||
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

/**
 * Copies ONLY the single lazy-loaded SIMD WebAssembly runtime needed by `svsOnnx.worker.ts`
 * into `dist/ort-wasm/` (excluded from SW precache and stripped from Android APK builds),
 * and serves `/ort-wasm/*` cleanly during `vite dev` / `vite preview`.
 */
function tympOrtWasmPlugin(): Plugin {
  let rootDir = '';
  let outDir = 'dist';
  let isBuild = false;
  const needed = ['ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm'];
  const srcDir = () => path.resolve(rootDir, 'node_modules/onnxruntime-web/dist');

  return {
    name: 'tymp-ort-wasm',
    configResolved(cfg) {
      rootDir = cfg.root;
      outDir = path.resolve(cfg.root, cfg.build.outDir);
      isBuild = cfg.command === 'build';
    },
    configureServer(server) {
      server.middlewares.use('/ort-wasm', (req, res, next) => {
        const name = path.basename((req.url || '').split('?')[0]);
        if (!needed.includes(name)) return next();
        const full = path.join(srcDir(), name);
        if (!fs.existsSync(full)) return next();
        res.setHeader('Content-Type', name.endsWith('.wasm') ? 'application/wasm' : 'application/javascript');
        fs.createReadStream(full).pipe(res);
      });
    },
    closeBundle() {
      if (!isBuild) return;
      const sDir = srcDir();
      if (!fs.existsSync(sDir)) return;
      const dstDir = path.join(outDir, 'ort-wasm');
      fs.mkdirSync(dstDir, { recursive: true });
      for (const f of needed) {
        const src = path.join(sDir, f);
        if (fs.existsSync(src)) {
          fs.copyFileSync(src, path.join(dstDir, f));
        }
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), tympOrtWasmPlugin(), tympSwPrecachePlugin()],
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
  worker: {
    format: 'es',
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('commonjsHelpers')) {
            return 'cjs-helpers';
          }
          if (id.includes('node_modules/opensheetmusicdisplay') || id.includes('node_modules/vexflow')) {
            return 'osmd';
          }
          return undefined;
        },
      },
    },
  },
});
