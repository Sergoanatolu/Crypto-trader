import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

for (const [symbol, level, suffix] of [
  ['ETHUSDT', 100, '?market=ETHUSDT&level=100'],
  ['ETHUSDT', -1, '?market=ETHUSDT'],
  [undefined, 100, ''],
  ['not-a-market', 100, ''],
]) test('notification clicks open correct chart: ' + suffix, async () => {
  const scope = 'https://app.example/Crypto-trader/'
  const handlers = new Map()
  const clients = { matchAll: async () => [], openWindow: async url => url }
  const self = { registration: { scope }, addEventListener: (key, value) => handlers.set(key, value) }
  runInNewContext(readFileSync('public/level-alert-sw.js', 'utf8'), { self, clients, URL })
  let opened
  handlers.get('notificationclick')({ notification: { close() {}, data: { symbol, level } }, waitUntil(p) { opened = p } })
  assert.equal(await opened, scope + suffix)
})
