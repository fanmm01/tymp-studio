/* Tymp Studio Service Worker — complete production shell + hashed assets + WASM precache */
const CACHE_NAME = '__TYMP_SW_CACHE_NAME__';
const PRECACHE_URLS = /* __TYMP_SW_PRECACHE_URLS__ */ [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/spessasynth_processor.min.js',
  '/wasm/tymp-core.js',
  '/wasm/tymp-core.wasm',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const uniqueUrls = [...new Set(PRECACHE_URLS)];
      const missing = [];
      await Promise.all(
        uniqueUrls.map(async (url) => {
          const res = await fetch(url, { cache: 'reload' });
          if (!res || !res.ok) {
            missing.push(`${url} (${res ? res.status : 'network'})`);
            return;
          }
          await cache.put(url, res);
        })
      );
      if (missing.length > 0) {
        await caches.delete(CACHE_NAME);
        throw new Error(`Tymp SW precache incomplete: ${missing.join(', ')}`);
      }
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k.startsWith('tymp-studio-shell-') && k !== CACHE_NAME)
          .map((k) => caches.delete(k))
      );
      await self.clients.claim();
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of clients) {
        client.postMessage({ type: 'TYMP_SW_READY', cache: CACHE_NAME, precached: PRECACHE_URLS.length });
      }
    })()
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // NEVER intercept API requests, WebSocket upgrades, or Range SoundFont streams
  if (url.pathname.startsWith('/api/')) return;
  if (req.headers.has('range')) return;

  // Navigation requests: network-first with cached index.html fallback for offline PWA cold boot
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put('/index.html', clone)).catch(() => {});
          }
          return res;
        })
        .catch(async () => {
          const cached = await caches.match('/index.html');
          return cached || caches.match('/') || Response.error();
        })
    );
    return;
  }

  // Immutable hashed assets, Worker chunks, WASM, and processor: cache-first with background refresh
  if (
    url.pathname.startsWith('/assets/') ||
    url.pathname.startsWith('/wasm/') ||
    url.pathname.startsWith('/svs/') ||
    url.pathname.startsWith('/icons/') ||
    url.pathname === '/spessasynth_processor.min.js' ||
    url.pathname === '/manifest.webmanifest'
  ) {
    event.respondWith(
      caches.match(req).then((cached) => {
        const net = fetch(req)
          .then((res) => {
            if (res && res.ok) {
              const clone = res.clone();
              caches.open(CACHE_NAME).then((c) => c.put(req, clone)).catch(() => {});
            }
            return res;
          })
          .catch(() => cached || Response.error());
        return cached || net;
      })
    );
  }
});
