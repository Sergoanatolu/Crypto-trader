/* global self, clients */
self.addEventListener('notificationclick', event => {
  event.notification.close()
  const url = new URL(self.registration.scope)
  const symbol = event.notification.data?.symbol
  if (typeof symbol === 'string' && /^[A-Z0-9]{2,24}USDT$/.test(symbol)) {
    url.searchParams.set('market', symbol)
    const level = event.notification.data?.level
    if (typeof level === 'number' && Number.isFinite(level) && level > 0) url.searchParams.set('level', String(level))
  }
  event.waitUntil((async () => {
    for (const client of await clients.matchAll({ type: 'window', includeUncontrolled: true })) {
      const current = new URL(client.url)
      if (current.origin === url.origin && current.pathname === url.pathname) {
        const tab = current.search === url.search ? client : await client.navigate(url.href)
        if (tab) return tab.focus()
      }
    }
    return clients.openWindow(url.href)
  })())
})

self.addEventListener('push', event => {
  let payload
  try { payload = event.data?.json() } catch { return }
  if (!payload || typeof payload.title !== 'string' || typeof payload.body !== 'string') return
  event.waitUntil(self.registration.showNotification(payload.title.slice(0, 100), {
    body: payload.body.slice(0, 180), tag: typeof payload.tag === 'string' ? payload.tag.slice(0, 100) : 'level-push',
    data: { symbol: payload.symbol, level: payload.level },
  }))
})

self.addEventListener('install', event => { event.waitUntil(self.skipWaiting()) })
self.addEventListener('activate', event => { event.waitUntil(clients.claim()) })
