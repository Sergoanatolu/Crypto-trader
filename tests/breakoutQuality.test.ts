import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { breakoutMarker, confirmedCandleMark, priceDrivesTrendCross } from '../src/analysis/breakoutEvidence.ts'
import { scenario } from '../src/analysis/context.ts'
import { trackBoundary } from '../src/analysis/boundaries.ts'
import { analysisConfig } from '../src/analysis/config.ts'
import { adaptiveDepthFloor } from '../src/market/orderFlow.ts'
import type { Setup, Zone } from '../src/analysis/types.ts'

const base = 1699999800
const zone: Zone = { id: 'test', frame: '5m', price: 100, high: 100.2, low: 99.8, kind: 'high', originalKind: 'high',
  createdAt: base + 300, anchorTime: base, lastTouch: base, touches: 3, reactions: 2, volumeRatio: 1,
  score: 75, status: 'WATCHING', roleReversed: false, breakTime: null, confirmedAt: null, distancePct: 0, distanceATR: 0 }

test('a moving line through flat prices cannot produce a breakout marker or confirmation', () => {
  const trend = { ...zone, projection: { at: base + 300, until: base + 1800, perSecond: -0.001, geometry: 85 } }
  const flat = [100, 100, 100, 100, 100].map((close, i) => ({ time: base + i * 300, open: close, close, high: 100.1, low: 99.9, volume: 5 + i }))
  const tracked = trackBoundary(trend, flat, flat.map(() => 1), analysisConfig)
  assert.equal(tracked.geometricCross, true)
  assert.ok(tracked.breakTime)
  assert.equal(tracked.confirmedAt, null)
  assert.equal(breakoutMarker({ level: tracked, status: tracked.status } as Setup), undefined)
  assert.equal(priceDrivesTrendCross(trend, 'LONG', 100, 101, base + 300, base + 600, 0.1), true)
  const mirror = { ...trend, projection: { ...trend.projection, perSecond: 0.001 } }
  assert.equal(priceDrivesTrendCross(mirror, 'SHORT', 100, 100, base + 300, base + 600, 0.1), false)
  assert.equal(priceDrivesTrendCross(mirror, 'SHORT', 100, 99, base + 300, base + 600, 0.1), true)
})

test('the marker preserves the actual close price and candle interval even after later confirmation', () => {
  const mark = confirmedCandleMark(base + 300, base + 600, 100.58)
  const level = { ...zone, breakMark: mark, breakTime: base + 600, confirmedAt: base + 900,
    retestMark: confirmedCandleMark(base + 900, base + 1200, 100.24) }
  assert.deepEqual(breakoutMarker({ level, status: 'CONFIRMED', signalTime: base + 900 } as Setup),
    { source: 'candle', from: (base + 300) * 1000, at: (base + 600) * 1000, price: 100.58 })
  assert.equal(breakoutMarker({ level, status: 'RETEST' } as Setup)?.price, 100.24)
})

test('opposing obstacles use their nearer projected edge and skip stale projections', () => {
  const setup = { level: zone, direction: 'LONG', updatedAt: base + 600, price: 100, volatilityPct: 1 } as Setup
  const projected = { ...zone, id: 'near', high: 101, low: 100.5, projection: { at: base + 300, until: base + 900, perSecond: -0.0006, geometry: 85 } }
  const expired = { ...projected, id: 'expired', projection: { ...projected.projection, until: base + 590 } }
  const context = scenario(setup, [zone, expired, projected, { ...zone, id: 'far', low: 102, high: 103 }])
  assert.equal(context.target, 100.32)
  assert.ok(context.target! < context.entry)
  assert.equal(context.riskReward, null)
})

test('the same relative depth is recognized across different USDT scales while respecting the manual floor', () => {
  const small = [60, 75, 85, 92, 120, 800]
  const large = small.map((value) => value * 10000)
  assert.ok(adaptiveDepthFloor(small) < 800)
  assert.equal(adaptiveDepthFloor(large), adaptiveDepthFloor(small) * 10000)
  assert.equal(adaptiveDepthFloor(small, 1000), 1000)
  assert.equal(adaptiveDepthFloor([50]), Infinity)
})
