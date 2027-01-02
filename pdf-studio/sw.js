/* Scoped Service Worker for LWS PDF Scanner & Editor (/pdf-studio/)
   Enables dedicated Home Screen install & offline shell without touching the main website. */
const CACHE_NAME = 'lws-pdf-studio-v1';
const SHELL_ASSETS = [
  '/pdf-studio/',
  '/pdf-studio/index.html',
  '/pdf-studio/styles.css?v=2',
  '/pdf-studio/scanner.js?v=2',
  '/pdf-studio/editor.js?v=2',
  '/pdf-studio/manifest.webmanifest',
  '/pdf-studio/icons/icon-192.png',
  '/pdf-studio/icons/icon-512.png',
  '/pdf-studio/icons/icon-maskable-512.png',
  '/pdf-studio/icons/apple-touch-icon.png',
  '/assets/logo-user.webp'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('lws-pdf-studio-') && k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match('/pdf-studio/index.html'))
    );
    return;
  }

  event.respondWith(
    caches.match(req).then((cached) => {
      const net = fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => cached);
      return cached || net;
    })
  );
});
