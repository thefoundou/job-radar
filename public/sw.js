// Service worker: shows the morning notification and opens the app when it's tapped.
// Pushes carry no payload; the text comes from /api/digest (sent with the Access cookie).
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let title = 'Job Radar';
    let body = 'New job matches are waiting.';
    try {
      const r = await fetch('/api/digest', { credentials: 'same-origin', cache: 'no-store' });
      if (r.ok) { const d = await r.json(); title = d.title || title; body = d.body || body; }
    } catch { /* fall back to the generic text */ }
    await self.registration.showNotification(title, { body, icon: '/icons/icon-192.png', badge: '/icons/icon-192.png', tag: 'daily-digest' });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) { if ('focus' in w) { w.navigate('/#today'); return w.focus(); } }
    return self.clients.openWindow('/#today');
  })());
});
