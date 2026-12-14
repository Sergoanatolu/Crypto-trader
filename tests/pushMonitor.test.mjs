import { strict as assert } from 'node:assert'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import * as webpush from 'web-push'
import { createPushMonitor, validSubscription } from '../server/push-monitor.mjs'

const fixture = { endpoint: 'https://fcm.googleapis.com/fcm/send/fake-test-device',
  keys: { p256dh: 'A'.repeat(87), auth: 'A'.repeat(22) } }
test('rejects subscriptions outside the browser push services', () => {
  assert.equal(validSubscription(fixture), true)
  for (const endpoint of ['http://fcm.googleapis.com/fcm/send/fake', 'https://fcm.googleapis.com.example.com/fcm/send/fake',
    'https://127.0.0.1/fcm/send/fake', 'https://fcm.googleapis.com:8080/fcm/send/fake']) {
    assert.equal(validSubscription({ ...fixture, endpoint }), false)
  }
})

test('the server pairs a separate phone, persists a PC alert and sends once with neither browser open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'crypto-push-test-'))
  const file = join(dir, 'data.json'), ownerKey = randomBytes(32).toString('base64url')
  let at = 1800000000000, price = 98, reachable = true
  const sent = []
  const options = { file, ownerKey, origins: ['https://pc.test'],
    vapid: { ...webpush.generateVAPIDKeys(), subject: 'mailto:owner@example.org' },
    getQuotes: async () => { if (!reachable) throw Error('offline'); return new Map([['BTCUSDT', { price, at }]]) },
    now: () => at, send: async (_device, payload) => { sent.push(payload) } }
  let monitor = createPushMonitor(options)
  const listen = () => new Promise(resolve => monitor.server.listen(0, '127.0.0.1', resolve))
  const close = () => new Promise(resolve => monitor.server.close(resolve))
  const api = (route, { key, body, origin = 'https://pc.test', method = body ? 'POST' : 'GET' } = {}) => fetch(
    'http://127.0.0.1:' + monitor.server.address().port + '/alert-api/' + route, {
      method, headers: { Origin: origin, ...(key ? { Authorization: 'Bearer ' + key } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    },
  )
  try {
    await listen()
    assert.equal((await api('owner')).status, 401)
    assert.equal((await api('owner', { key: ownerKey, origin: 'https://unknown.test' })).status, 403)
    const rule = { symbol: 'BTCUSDT', target: 100, withinPct: .3 }
    assert.equal((await api('rules', { key: ownerKey, body: rule })).status, 409)
    const { code } = await (await api('pairs', { key: ownerKey, body: {} })).json()
    assert.equal((await api('phone', { body: { code, subscription: fixture } })).status, 201)
    assert.equal((await api('phone', { body: { code, subscription: fixture } })).status, 401)
    await monitor.tick()
    assert.deepEqual(sent.map(x => x.tag), ['level-test'])
    const created = await (await api('rules', { key: ownerKey, body: rule })).json()
    assert.equal(created.alert.status, 'armed')
    await close()

    monitor = createPushMonitor(options)
    // No browser/API calls: only the restarted server poller runs.
    at += 5000; reachable = false; await monitor.tick()
    assert.equal(sent.length, 1)
    at += 5000; reachable = true; price = 99.6; await monitor.tick()
    assert.equal(sent.length, 1)
    at += 5000; price = 99.8; await monitor.tick()
    assert.equal(sent.length, 2)
    assert.equal(sent[1].symbol, 'BTCUSDT')
    assert.equal(sent[1].tag, 'level-' + created.alert.id)
    at += 5000; price = 100.2; await monitor.tick()
    assert.equal(sent.length, 2)
    await listen()
    const state = await (await api('owner', { key: ownerKey })).json()
    assert.equal(state.alerts[0].status, 'fired')
    assert.equal('subscription' in state.devices[0], false)
  } finally {
    if (monitor.server.listening) await close()
    rmSync(dir, { recursive: true, force: true })
  }
})
