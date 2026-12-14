import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Bar } from '../src/levels.ts'
import { forecastMotion, upcomingBreakout } from '../src/analysis/breakoutForecast.ts'
import type { ScanRow } from '../src/analysis/types.ts'

const at = 1800000000
function fixture(direction: 'LONG' | 'SHORT') {
  const sign = direction === 'LONG' ? 1 : -1
  const bars: Bar[] = Array.from({ length: 12 }, (_, i) => {
    const close = 100 - sign * (1.1 - i * 0.06)
    return { time: at - (12 - i) * 300, open: close, high: close + .12, low: close - .12, close, volume: 100 }
  })
  const contacts = [at - 7200, at - 6000, at - 4800].map(time => ({ at: time, confirmedAt: time + 300, deviation: .1 }))
  const row = { status: 'WATCHING', direction, frame: '5m', price: bars.at(-1)!.close, level: {
    price: 100, high: 100, low: 100, breakTime: null, confirmedAt: null, touchHistory: { valid: contacts },
  }, weeklyContext: { complete: true, hours: 168 } } as ScanRow
  return { row, bars }
}

test('approach estimate is symmetric and a 10–180 minute band is not an exact timestamp', () => {
  for (const direction of ['LONG', 'SHORT'] as const) {
    const { row, bars } = fixture(direction)
    row.forecastMotion = forecastMotion(row, bars, at)
    assert.ok(row.forecastMotion)
    const candidate = upcomingBreakout(row, at * 1000)!
    assert.ok(Math.abs(candidate.minutes - 36.67) < .1)
    assert.deepEqual([candidate.from, candidate.to], [30, 60])
  }
})

test('no forecast with a gap, an incomplete week, a stall, a prior wick or too few verified tests', () => {
  const { row, bars } = fixture('LONG')
  assert.equal(forecastMotion(row, bars.filter((_, i) => i !== 3), at), undefined)
  assert.equal(forecastMotion({ ...row, weeklyContext: { ...row.weeklyContext!, complete: false } }, bars, at), undefined)
  assert.equal(forecastMotion(row, bars.map(b => ({ ...b, close: 99.5 })), at), undefined)
  assert.equal(forecastMotion(row, bars.map((b, i) => i === 8 ? { ...b, high: 100.1 } : b), at), undefined)
  assert.equal(forecastMotion({ ...row, level: { ...row.level, touchHistory: {
    ...row.level.touchHistory!, valid: row.level.touchHistory!.valid.slice(1),
  } } }, bars, at), undefined)
})

test('rejects stale or crossed levels and estimates outside ten minutes to three hours', () => {
  const { row, bars } = fixture('LONG')
  row.forecastMotion = forecastMotion(row, bars, at)
  assert.equal(upcomingBreakout(row, at * 1000, 100), undefined)
  assert.equal(upcomingBreakout(row, at * 1000, 99.95), undefined)
  assert.equal(upcomingBreakout({ ...row, firstCrossAt: at * 1000 - 1 }, at * 1000), undefined)
  assert.equal(upcomingBreakout({ ...row, status: 'BREAKOUT' }, at * 1000), undefined)
  assert.equal(upcomingBreakout(row, at * 1000 + 316000), undefined)
  row.forecastMotion = { ...row.forecastMotion!, speed: .002 }
  assert.equal(upcomingBreakout(row, at * 1000), undefined)
  assert.deepEqual([upcomingBreakout(row, at * 1000, 99.7)?.from, upcomingBreakout(row, at * 1000, 99.7)?.to], [120, 180])
})
