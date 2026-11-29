// Service worker: shows the morning notification and opens the app when it's tapped.
// Pushes carry no payload; the text and tap target come from /api/push/message (sent with the Access cookie).
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let msg = { title: 'Job Radar', body: 'New job matches are waiting.', url: '/#today', tag: 'job-radar' };
    try {
      const r = await fetch('/api/push/message', { credentials: 'same-origin', cache: 'no-store' });
      if (r.ok) msg = { ...msg, ...(await r.json()) };
    } catch { /* fall back to the generic text */ }
    await self.registration.showNotification(msg.title, {
      body: msg.body, icon: '/icons/icon-192.png', badge: '/icons/icon-192.png', tag: msg.tag, data: { url: msg.url },
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/#today';
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) { if ('focus' in w) { w.navigate(url); return w.focus(); } }
    return self.clients.openWindow(url);
  })());
});
