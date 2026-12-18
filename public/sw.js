// SPDX-License-Identifier: MIT
/**
 * LuckyNonce PWA Service Worker.
 * Uses network-first caching for the app shell and static assets so mining
 * logic always stays fresh when online, while strictly bypassing /api/* routes
 * (SSE /api/events, /api/work, /api/submit, /api/progress, etc.).
 */
const CACHE_NAME = 'luckynonce-shell-v21';
const APP_SHELL = [
  '/',
  '/css/style.css',
  '/js/app.js',
  '/js/miner.js',
  '/js/worker.js',
  '/js/format.js',
  '/js/tour.js',
  '/js/widget.js',
  '/js/sourceDrawer.js',
  '/shared/address.js',
  '/shared/sha256.js',
  '/manifest.webmanifest',
  '/favicon.svg',
  '/icons/icon-180.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(APP_SHELL);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith('luckynonce-shell-') && k !== CACHE_NAME).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return; // never buffer/cache live SSE or mining RPC endpoints

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    try {
      const fresh = await fetch(req);
      if (fresh && fresh.ok && fresh.type === 'basic') {
        cache.put(req, fresh.clone()).catch(() => {});
      }
      return fresh;
    } catch {
      const cached = await cache.match(req, { ignoreSearch: true });
      if (cached) return cached;
      if (req.mode === 'navigate') {
        const shell = await cache.match('/');
        if (shell) return shell;
      }
      return new Response('Offline — Waiting for LuckyNonce server', {
        status: 503,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }
  })());
});
