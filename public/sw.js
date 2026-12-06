// Cache the app shell so it opens instantly (and offline). Live data is always fetched fresh.
const CACHE = 'commute-v4';
const SHELL = ['/', '/index.html', '/style.css', '/config.js', '/app.js', '/icon.svg', '/manifest.webmanifest'];
const NET_TIMEOUT_MS = 3_000;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  // Network first with a short timeout so flaky train signal falls back to cache quickly.
  e.respondWith(
    (async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), NET_TIMEOUT_MS);
      try {
        const res = await fetch(e.request, { signal: ctrl.signal });
        clearTimeout(timer);
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      } catch {
        clearTimeout(timer);
        const cached = await caches.match(e.request);
        if (cached) return cached;
        return fetch(e.request);
      }
    })(),
  );
});
