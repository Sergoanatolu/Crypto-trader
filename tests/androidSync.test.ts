import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { desktopToken, LinkExpired, pairPhone, revokePhone, syncPhone, type UpdateAlerts } from '../src/androidSync.ts'
import { armLevelAlert, updateLevelAlert, type LevelAlert } from '../src/levelAlerts.ts'

const now = 1800000000000
const make = (id: string) => armLevelAlert(id, 'BTCUSDT', 100, .3, now, { price: 98, at: now })
const finish = (id: string, price: number) => updateLevelAlert(make(id), { price, at: now + 10 }, now + 10)
const snapshot = (revision: number, alerts: LevelAlert[]) => ({ revision, connected: true, alerts })

function localStorageMock(initial: LevelAlert[]) {
  let rows = initial
  const update: UpdateAlerts = async edit => { rows = edit(rows); return true }
  return { update, read: () => rows }
}

test('a fresh desktop key stays out of URLs and is used for both pairing and unlinking', async t => {
  const token = desktopToken()
  assert.match(token, /^[A-Za-z0-9_-]{43}$/)
  assert.notEqual(desktopToken(), token)
  const pair = { code: 'ABCD2345WXYZ', expiresAt: now + 600000 }
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(new Headers(options.headers).get('Authorization'), 'Bearer ' + token)
    assert.equal(options.cache, 'no-store')
    assert.equal(options.credentials, 'omit')
    assert.equal(options.redirect, 'error')
    assert.equal(url.includes(token), false)
    requests.push(options.method + ' ' + new URL(url).pathname)
    return Response.json(options.method === 'POST' ? pair : { ok: true })
  })
  assert.deepEqual(await pairPhone(token), pair)
  await revokePhone(token)
  assert.deepEqual(requests, ['POST /v1/pair', 'DELETE /v1/link'])
})

test('new connection uploads existing levels and a later deletion despite an unchanged remote revision', async t => {
  const storage = localStorageMock([make('old'), finish('fired', 99.8)])
  const token = desktopToken()
  const paths: string[] = []
  let saved = snapshot(0, [])
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const path = url.split('/v1/')[1]
    paths.push(path)
    if (path === 'state') return Response.json(saved)
    if (path === 'state?since=' + saved.revision) return new Response(null, { status: 204 })
    assert.equal(path, 'sync')
    const { alerts, revision } = JSON.parse(String(options.body))
    assert.equal(revision, saved.revision)
    saved = snapshot(revision + 1, alerts)
    return Response.json(saved)
  })
  const previous = await syncPhone(token, storage.update)
  assert.deepEqual(saved.alerts, storage.read())
  await syncPhone(token, storage.update, previous)
  await storage.update(rows => rows.slice(1))
  await syncPhone(token, storage.update, previous)
  assert.deepEqual(saved.alerts, [finish('fired', 99.8)])
  assert.deepEqual(paths, ['state', 'sync', 'state?since=1', 'state?since=1', 'sync'])
})

test('a conflict converges on first relay results and re-reads intervening local deletes', async t => {
  const storage = localStorageMock([make('a'), make('b'), make('removed'), finish('done', 100.5)])
  const remote = [finish('a', 99.8), finish('b', 100.5), make('removed'), finish('done', 99.8)]
  const expected = [finish('a', 99.8), finish('b', 100.5), finish('done', 99.8)]
  let writes = 0
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url.endsWith('/state')) return Response.json(snapshot(0, []))
    const { revision, alerts } = JSON.parse(String(options.body))
    if (++writes === 1) {
      await storage.update(rows => rows.filter(row => row.id !== 'removed'))
      return Response.json(snapshot(1, remote), { status: 409 })
    }
    assert.equal(revision, 1)
    assert.deepEqual(alerts, expected)
    return Response.json(snapshot(2, remote.filter(row => row.id !== 'removed')))
  })
  await syncPhone(desktopToken(), storage.update)
  assert.deepEqual(storage.read(), expected)
  assert.equal(writes, 2)
})

test('network failure and invalid responses preserve local data for a later retry', async t => {
  const storage = localStorageMock([make('a')])
  const token = desktopToken()
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    calls++
    if (calls === 1) throw Error('offline')
    if (calls === 2) return Response.json({ revision: 0, connected: false, alerts: [null] })
    if (calls === 3) return Response.json(snapshot(2, [finish('a', 100.1)]))
    return Response.json({}, { status: 401 })
  })
  for (const error of [/offline/, /Invalid relay state/]) {
    await assert.rejects(syncPhone(token, storage.update), error)
    assert.deepEqual(storage.read(), [make('a')])
  }
  await syncPhone(token, storage.update)
  assert.deepEqual(storage.read(), [finish('a', 100.1)])
  await assert.rejects(syncPhone(token, storage.update), LinkExpired)
  assert.deepEqual(storage.read(), [finish('a', 100.1)])
})
