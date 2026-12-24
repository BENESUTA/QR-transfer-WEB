'use strict';
const prefix = 'lumen-optical-' + self.registration.scope + '-';
const key = prefix + '54cee643084778a';
const assets = ['index.html', 'icon.svg', 'manifest.webmanifest'];
self.addEventListener('install', (e) =>
  e.waitUntil(
    (async () => {
      const box = await caches.open(key);
      await box.addAll(assets.map((n) => new Request(new URL(n, self.registration.scope), { cache: 'reload' })));
      await self.skipWaiting();
    })()
  )
);
self.addEventListener('activate', (e) =>
  e.waitUntil(
    (async () => {
      const all = await caches.keys();
      await Promise.all(all.filter((n) => n.startsWith(prefix) && n !== key).map((n) => caches.delete(n)));
      await self.clients.claim();
    })()
  )
);
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url),
    scope = self.registration.scope;
  if (e.request.method !== 'GET' || !url.href.startsWith(scope)) return;
  // A navigation request can include the role fragment, e.g. /project/#receive.
  const name = url.pathname.slice(new URL(scope).pathname.length) || 'index.html';
  if (assets.includes(name))
    e.respondWith(
      caches
        .open(key)
        .then((box) => box.match(new URL(name, scope)))
        .then((hit) => hit || fetch(e.request))
    );
});
