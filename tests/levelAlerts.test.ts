import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { armLevelAlert, decodeLevelAlerts, updateLevelAlert } from '../src/levelAlerts.ts'

const now = 1800000000000
const make = (price: number) => armLevelAlert('level-1', 'BTCUSDT', 100, .3, now, { price, at: now })
const feed = (alert: ReturnType<typeof make>, price: number, moment = now + 1000) =>
  updateLevelAlert(alert, { price, at: moment }, now + 1000)

test('one alert approaching a marked level from either side', () => {
  for (const [initial, tooFar, near] of [[98, 99.6, 99.75], [102, 100.4, 100.25]]) {
    const armed = make(initial)
    assert.equal(feed(armed, tooFar), armed)
    const fired = feed(armed, near)
    assert.equal(fired.status, 'fired')
    assert.equal(fired.result?.price, near)
    assert.equal(feed(fired, near), fired)
  }
})

test('does not produce late notifications, or act on stale, old or invalid quotes', () => {
  const armed = make(98)
  assert.equal(feed(armed, 100.1).status, 'passed')
  assert.equal(feed(armed, 100).status, 'passed')
  assert.equal(feed(armed, 99.8, now - 100), armed)
  assert.equal(feed(armed, 99.8, now - 60_000), armed)
  assert.equal(feed(armed, 99.8, now + 60_000), armed)
  assert.equal(feed(armed, NaN), armed)
})

test('storage filters malformed rows and uses the first fresh quote when the side is unknown', () => {
  assert.deepEqual(decodeLevelAlerts([null, { ...make(98), target: 0 }, make(98)]), [make(98)])
  const bare = armLevelAlert('level-2', 'BTCUSDT', 100, .3, now)
  const armed = feed(bare, 101)
  assert.equal(armed.side, 1)
  assert.equal(feed(armed, 100.2).status, 'fired')
})
