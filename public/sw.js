const CACHE = 'krikbuzz-shell-v6';
const SHELL = ['/', '/app.js', '/voice.js', '/app.css', '/icon.svg', '/manifest.webmanifest'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(key => key.startsWith('krikbuzz-shell-') && key !== CACHE)
      .map(key => caches.delete(key))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || !SHELL.includes(url.pathname)) return;
  event.respondWith(fetch(event.request).catch(() => caches.match(url.pathname)));
});

self.addEventListener('push', event => {
  let alert;
  try { alert = event.data?.json(); } catch { return; }
  if (alert?.type !== 'wicket' || !Number.isSafeInteger(alert.seq)
    || typeof alert.title !== 'string' || typeof alert.body !== 'string') return;
  event.waitUntil(self.registration.showNotification(alert.title, {
    body: alert.body, icon: '/icon.svg', tag: 'wicket-' + alert.seq,
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const matchUrl = new URL('/', self.location.origin).href;
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const match = windows.find(client => client.url === matchUrl);
    if (match) await match.focus();
    else await self.clients.openWindow(matchUrl);
  })());
});
