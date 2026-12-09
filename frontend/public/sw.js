// ThetaGrid service worker: shows push alerts even when the app is closed.
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()))

self.addEventListener('push', (event) => {
  let d = {}
  try { d = event.data ? event.data.json() : {} } catch { d = { title: 'ThetaGrid', body: event.data?.text() } }
  event.waitUntil(self.registration.showNotification(d.title || 'ThetaGrid', {
    body: d.body || '',
    tag: d.tag || undefined,
    renotify: !!d.tag && !d.silent, // live P&L replaces itself quietly
    silent: !!d.silent,
    requireInteraction: !!d.urgent,
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    vibrate: d.silent ? [] : d.urgent ? [200, 100, 200, 100, 200] : [150],
    data: { url: '/' },
  }))
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    for (const c of all) {
      if ('focus' in c) return c.focus()
    }
    return self.clients.openWindow('/')
  })())
})
