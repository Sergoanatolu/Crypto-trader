/* global self, clients */
self.addEventListener('notificationclick', event => {
  event.notification.close()
  const url = new URL(self.registration.scope)
  const symbol = event.notification.data?.symbol
  if (typeof symbol === 'string' && /^[A-Z0-9]{2,24}USDT$/.test(symbol)) url.searchParams.set('market', symbol)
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
