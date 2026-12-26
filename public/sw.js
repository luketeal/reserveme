// Shows alerts, and opens the app when one is tapped.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let alert = {};
  try { alert = event.data.json(); } catch { /* show the default below */ }
  // Phones require every push to show something.
  event.waitUntil(self.registration.showNotification(alert.title || 'Reserveme', {
    body: alert.body || 'Open the app to see what changed.',
    tag: alert.tag, icon: 'icon-192.png', badge: 'badge.png', vibrate: [80, 120, 80],
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const page = pages.find((p) => p.url.startsWith(self.registration.scope));
    if (page) return page.focus();
    return self.clients.openWindow(self.registration.scope);
  })());
});
