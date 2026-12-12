import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { Bar } from '../src/levels.ts'
import { breakoutMarker } from '../src/analysis/breakoutEvidence.ts'
import { analysisConfig } from '../src/analysis/config.ts'
import { SignalStability } from '../src/analysis/signalStability.ts'
import type { Direction, ScanRow } from '../src/analysis/types.ts'

const start = 1_700_001_000
const step = 60
const cfg = { ...analysisConfig, confirmCloses: 2, confirmRVOL: 1 }
const row = (direction: Direction = 'LONG'): ScanRow => {
  const kind = direction === 'LONG' ? 'high' : 'low'
  return { id: `model-${direction}`, symbol: 'BTCUSDT', frame: '1m', direction, boundaryType: 'horizontal', formation: 'horizontal',
    status: 'PRE_BREAKOUT', confirmed: true, updatedAt: start, signalTime: start, price: direction === 'LONG' ? 99.7 : 100.3,
    setupScore: 84.7, quoteVolume: 1e8, change: 0, checkedAt: start * 1000, levelScore: 85, compressionScore: 90,
    consolidationScore: 0, breakoutScore: 0, factors: [], rvol: 2, volatilityPct: 1, confluence: null, tickSize: 0.01,
    structure: { score: 90, direction, start: start - 600, end: start, low: 97, high: 103, duration: 10,
      atrRatio: 0.6, bbRatio: 0.6, volumeRatio: 0.8, approachATR: 0.7, reasons: ['Спрямовані відскоки'],
      anchors: [{ time: start - 180, price: direction === 'LONG' ? 98.8 : 101.2 }] },
    level: { id: `boundary-${direction}`, frame: '1m', price: 100, low: 99.8, high: 100.2, kind, originalKind: kind,
      createdAt: start - 240, anchorTime: start - 600, lastTouch: start - 120, touches: 4, reactions: 4,
      score: 85, volumeRatio: 1, status: 'WATCHING', roleReversed: false, breakTime: null, confirmedAt: null, distancePct: 0.4, distanceATR: 0.4 },
  }
}
function feed(prices: number[]): Bar[] {
  const prefix = Array.from({ length: 20 }, (_, index) => ({ time: start - (20 - index) * step,
    open: 100, high: 100.1, low: 99.9, close: 100, volume: 1 }))
  return [...prefix, ...prices.map((close, index) => ({ time: start + index * step,
    open: close, high: close + 0.1, low: close - 0.1, close, volume: 4 }))]
}
const volatility = (bars: Bar[]) => bars.map(() => 1)

for (const direction of ['LONG', 'SHORT'] as const) test(`${direction} keeps its initial identity through a confirmed directional breakout`, () => {
  const engine = new SignalStability(), model = row(direction)
  const record = engine.accept(model, start * 1000 + 500, cfg, start, model.price)!
  const sign = direction === 'LONG' ? 1 : -1
  const bars = feed([100 + sign * 0.6, 100 + sign * 0.9])
  engine.closed(record, bars, volatility(bars), )
  const current = engine.lockedRow(record, model)
  assert.deepEqual(record.history.map((entry) => entry.status), ['PRE_BREAKOUT', 'BREAKOUT', 'CONFIRMED'])
  assert.equal(current.direction, direction)
  assert.equal(current.signalId, record.id)
  assert.equal(current.firstDetectedAt, start + 0.5)
  assert.equal(record.history[0].score, 84.7)
  assert.deepEqual(record.initialReasons, ['Спрямовані відскоки'])
  assert.equal(breakoutMarker(current)?.price, bars.at(-2)!.close)
})

test('a live cross is recorded immediately, and the first close back inside is a false breakout', () => {
  const engine = new SignalStability(), model = row(), record = engine.accept(model, start * 1000, cfg, start, model.price)!
  const mark = { source: 'trade' as const, at: start * 1000 + 5000, price: 100.5 }
  engine.quote(record, { ...model, status: 'BREAKOUT', level: { ...model.level, breakMark: mark } }, mark.at, mark.at, false)
  assert.equal(record.current.status, 'BREAKOUT')
  const bars = feed([100])
  engine.closed(record, bars, volatility(bars), )
  assert.equal(record.current.status, 'FALSE_BREAKOUT')
  assert.equal(record.current.reason, 'returned-through-zone')
  assert.deepEqual(breakoutMarker(engine.lockedRow(record, model)), mark)
})

test('retest uses the original breakout boundary and the breakout retains its mark', () => {
  const engine = new SignalStability(), model = row(), record = engine.accept(model, start * 1000, cfg, start, model.price)!
  const bars = feed([100.6, 100.9, 100.25])
  engine.closed(record, bars, volatility(bars), )
  assert.equal(record.current.status, 'RETEST')
  assert.equal(record.boundary.breakMark?.price, 100.6)
  assert.equal(record.boundary.retestMark?.price, 100.25)
  assert.equal(record.history.filter((event) => event.mark).length, 2)
})

test('invalidation is immediate and a subsequent opposite setup gets an independent identity', () => {
  const engine = new SignalStability(), original = row(), opposite = row('SHORT')
  const record = engine.accept(original, start * 1000, cfg, start, original.price)!
  assert.equal(engine.accept(opposite, start * 1000 + 1, cfg, start, opposite.price), undefined)
  const invalidatedAt = start * 1000 + 200
  assert.ok(engine.priceInvalidation(record, 98.4, invalidatedAt))
  assert.equal(record.current.reason, 'structure-broken')
  const newSignal = engine.accept(opposite, invalidatedAt + 1, cfg, start, opposite.price)!
  assert.notEqual(newSignal.id, record.id)
  assert.equal(record.initial.direction, 'LONG')
  assert.equal(record.current.status, 'INVALIDATED')
  assert.equal(newSignal.initial.direction, 'SHORT')
})

test('a refitted projection preserves its original equation and a materially changed version gets a new ID', () => {
  const engine = new SignalStability(), original = row()
  original.level.projection = { at: start, until: start + 600, geometry: 78, perSecond: 0.001 }
  const record = engine.accept(original, start * 1000, cfg, start, original.price)!
  const refit = structuredClone(original)
  refit.level.projection!.perSecond = 0.00101
  refit.level.price += 0.01
  assert.equal(engine.accept(refit, start * 1000 + 2000, cfg, start, refit.price)?.id, record.id)
  assert.deepEqual(engine.lockedRow(record, refit).level.projection, original.level.projection)
  refit.level.high += 3; refit.level.low += 3; refit.level.price += 3
  const version = engine.version(refit, start + 3)
  assert.notEqual(version.id, original.id)
  assert.notEqual(engine.accept(version, start * 1000 + 3000, cfg, start, refit.price)?.id, record.id)
})

test('rescanning the same candle does not age out or rewrite the signal', () => {
  const engine = new SignalStability(), model = row(), record = engine.accept(model, start * 1000, cfg, start, model.price)!
  const first = feed([99.6])
  for (let i = 0; i < 3; i++) engine.closed(record, first, volatility(first), )
  assert.equal(record.misses, 1)
  assert.equal(record.history.length, 1)
  const second = feed([99.6, 99.6])
  engine.closed(record, second, volatility(second), )
  assert.equal(record.current.reason, 'structure-lost')
  assert.equal(engine.lockedRow(record, model).firstDetectedAt, start)
})

test('related timeframes share the episode while independent levels keep separate history', () => {
  const engine = new SignalStability(), model = row(), next = { ...model, id: 'other-frame', frame: '3m' }
  const original = engine.accept(model, start * 1000, cfg, start, model.price)!
  assert.equal(engine.accept(next, start * 1000 + 500, cfg, start, model.price), undefined)
  const far = { ...next, level: { ...next.level, price: 103, low: 102.8, high: 103.2 } }
  assert.notEqual(engine.accept(far, start * 1000 + 1000, cfg, start, model.price)?.id, original.id)
  engine.quote(original, { ...model, setupScore: 91.2 }, start * 1000 + 1500, start * 1000 + 1500, true)
  assert.equal(original.initial.setupScore, 84.7)
  assert.deepEqual(original.history.map((entry) => entry.score), [84.7, 91.2])
})

test('WebSocket recovery and a restored checkpoint preserve the trade mark, age and confirmation', () => {
  const engine = new SignalStability(), model = row(), record = engine.accept(model, start * 1000, cfg, start, model.price)!
  const mark = { source: 'trade' as const, at: start * 1000 + 5000, price: 100.6 }
  engine.quote(record, { ...model, status: 'BREAKOUT', level: { ...model.level, breakMark: mark } }, mark.at, mark.at, false)
  const restored = new SignalStability(engine.drain())
  const recovered = restored.match(model, start + 30)!
  const incomplete = feed([100.6, 100.8]).filter((bar) => bar.time !== start)
  restored.closed(recovered, incomplete, volatility(incomplete), )
  assert.equal(recovered.current.status, 'BREAKOUT')
  const repaired = feed([100.6, 100.8])
  restored.closed(recovered, repaired, volatility(repaired), )
  assert.equal(recovered.current.status, 'CONFIRMED')
  assert.deepEqual(recovered.boundary.breakMark, mark)
  assert.equal(recovered.id, record.id)
  assert.equal(restored.lockedRow(recovered, model).firstDetectedAt, start)
})
