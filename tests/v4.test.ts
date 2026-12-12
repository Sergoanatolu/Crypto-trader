import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { Bar } from '../src/levels.ts'
import type { ScanRow, Zone } from '../src/analysis/types.ts'
import { analysisConfig } from '../src/analysis/config.ts'
import { rangeBoundaries, trackBoundary } from '../src/analysis/boundaries.ts'
import { crossedBoundary, edgeAt, grade, hunterDefaults, qualifies, readyReasons } from '../src/analysis/hunter.ts'
import { analyzeMarket, replaySignals } from '../src/analysis/engine.ts'
import { horizontalLevels } from '../src/analysis/horizontal.ts'
import { readFileSync } from 'node:fs'
import { SignalLedger } from '../src/analysis/journal.ts'
import { measureOutcome } from '../src/analysis/outcomes.ts'

const frame = '5m', step = 300, epoch = 1700000100
const fixture = JSON.parse(readFileSync(new URL('./fixtures/btcusdt-5m.json', import.meta.url), 'utf8'))
const barsFor = (prices: number[]): Bar[] => prices.map((close, index) => ({
  time: epoch + index * step, open: close, close, high: close + 0.1, low: close - 0.1, volume: index < 25 ? 100 : 300,
}))
function boundary(direction: 'LONG' | 'SHORT'): Zone {
  const kind = direction === 'LONG' ? 'high' : 'low'
  return { id: kind, frame, originalKind: kind, kind, low: 99.75, high: 100.25, price: 100,
    createdAt: epoch + 20 * step, anchorTime: epoch + 10 * step, lastTouch: epoch + 19 * step,
    touches: 3, reactions: 3, score: 75, volumeRatio: 1, roleReversed: false, status: 'APPROACHING',
    breakTime: null, confirmedAt: null, distancePct: 0, distanceATR: 0 }
}

for (const direction of ['LONG', 'SHORT'] as const) test(`boundary and trend lifecycle is mirrored for ${direction}`, () => {
  const sign = direction === 'LONG' ? 1 : -1
  for (const perSecond of [0, sign * .0001]) {
    const zone = boundary(direction), at = epoch + 26 * step
    if (perSecond) zone.projection = { at, perSecond, until: epoch + 35 * step, geometry: 88 }
    const history = Array.from({ length: 25 }, () => 100 - sign * 0.7)
    const prices = [...history, 100 + sign * 0.28, 100 + sign * .75, 100 + sign * .85, 100 + sign * .28, 100 - sign * 0.7]
    const original = barsFor(prices)
    const run = (count: number) => trackBoundary(zone, original.slice(0, count), Array(count).fill(1), analysisConfig)
    assert.equal(run(26).status, 'BREAKOUT')
    assert.equal(run(26).confirmedAt, null)
    assert.equal(run(28).status, 'CONFIRMED')
    assert.equal(run(29).status, 'RETEST')
    const failed = run(30)
    assert.equal(failed.status, 'FALSE_BREAKOUT')
    assert.equal(failed.breakTime, run(26).breakTime)
    assert.equal(edgeAt(zone, direction, epoch + 40 * step), edgeAt(zone, direction, epoch + 35 * step))
    assert.ok(crossedBoundary(direction, edgeAt(zone, direction, at), 100 + sign * .5, edgeAt(zone, direction, at), edgeAt(zone, direction, at)))
  }
})

test('consolidation proposes two causal boundary types with separate directions', () => {
  const bars = barsFor(Array.from({ length: 90 }, (_, i) => 100 + 1.5 * Math.sin(i * Math.PI / 4))).map((bar) => ({ ...bar, time: bar.time + 600 }))
  const cfg = { ...analysisConfig, zoneATR: .2 }
  const zones = rangeBoundaries(bars, Array(bars.length).fill(1), '5m', cfg, 0.01)
  assert.ok(zones.some(({ zone }) => zone.kind === 'high'))
  assert.ok(zones.some(({ zone }) => zone.kind === 'low'))
  for (const { zone, range } of zones) {
    assert.ok(zone.createdAt >= range.end + step)
    assert.ok(zone.touches >= 2)
    assert.ok(zone.low < zone.high)
    assert.equal(zone.breakTime, null)
  }
})

test('touch too soon after a departure cannot become a touch while the same contact continues', () => {
  const bars = barsFor([100, 99, 99, 100, 100, 100, 99, 99, 100, 98.8])
  const pivot = { index: 0, confirmedAt: 1, time: bars[0].time, price: 100, kind: 'high' as const, atr: 1 }
  const config = { ...analysisConfig, independentBars: 5 }
  assert.equal(horizontalLevels(bars.slice(0, 6), Array(6).fill(1), [pivot], frame, config)[0].touches, 1)
  assert.equal(horizontalLevels(bars.slice(0, 9), Array(9).fill(1), [pivot], frame, config)[0].touches, 1)
  assert.equal(horizontalLevels(bars, Array(bars.length).fill(1), [pivot], frame, config)[0].touches, 2)
})

test('READY is strict, needs known space and is never produced by stale or partial volume', () => {
  const zone = boundary('LONG')
  const source = analyzeMarket({ symbol: 'BTCUSDT', frame, bars: fixture.bars, now: Date.parse(fixture.fetchedAt) }).setups[0]
  const row = grade({ ...source, level: { ...zone, distancePct: .05 }, status: 'READY', direction: 'LONG',
    boundaryType: 'range', consolidationScore: 95, levelScore: 90, compressionScore: 0,
    scenario: { ...source.scenario!, freeSpacePct: 1.1 }, quoteVolume: 1e7, change: 0,
    checkedAt: 2000, freshUntil: 2500, price: 100, confirmed: true, rvol: null,
  } as ScanRow, hunterDefaults)
  assert.deepEqual(readyReasons(row, hunterDefaults, { volume: row.quoteVolume, current: true }), [])
  assert.equal(qualifies(row, hunterDefaults, 2200), 'NEAR LEVEL')
  assert.equal(qualifies({ ...row, livePrice: 101 }, hunterDefaults, 2200), null)
  assert.equal(qualifies({ ...row, dataQuality: 'repairing' }, hunterDefaults, 2200), null)
  assert.equal(qualifies(row, hunterDefaults, 2501), null)
  assert.ok(readyReasons({ ...row, scenario: undefined }, hunterDefaults, { volume: null, current: false }).includes('limited-space'))
})

test('replay emits boundary-only events and identical past decisions after append', () => {
  const bars = fixture.bars as Bar[]
  const input = { symbol: 'BTCUSDT', frame, bars }
  const before = replaySignals({ ...input, bars: bars.slice(0, 220) })
  const later = replaySignals({ ...input, bars: bars.slice(0, 250) })
  assert.ok(before.length)
  assert.ok(before.every((row) => row.boundaryType && ['horizontal', 'trend', 'range'].includes(row.boundaryType)))
  assert.deepEqual(later.slice(0, before.length), before)
})

test('live outcome skips the candle already in progress at detection time', () => {
  const source = analyzeMarket({ symbol: 'BTCUSDT', frame, bars: fixture.bars, now: Date.parse(fixture.fetchedAt) }).setups[0]
  const bars = barsFor([100, 150, 102, 103])
  const updatedAt = bars[1].time
  const [snapshot] = new SignalLedger().ingest([{ ...source, price: 100, direction: 'LONG', updatedAt }], analysisConfig, (updatedAt + 10) * 1000).snapshots
  const outcome = measureOutcome(snapshot, bars)
  assert.equal(outcome.horizonsPct['5'], 2)
  assert.ok(outcome.mfePct! < 4)
})
