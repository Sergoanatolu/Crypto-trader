import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { analysisConfig } from '../src/analysis/config.ts'
import { analyzeMarket } from '../src/analysis/engine.ts'
import { beforeBreakout, decodeSniper, sniperDefaults, sniperStages } from '../src/analysis/radar.ts'
import { horizontalLevels } from '../src/analysis/horizontal.ts'
import { topSetups } from '../src/analysis/runtime.ts'
import type { ScanRow } from '../src/analysis/types.ts'
import { DensityTracker, parseAggTrade } from '../src/market/orderFlow.ts'
import { OrderBookSync } from '../src/market/orderBookSync.ts'
import { validateBreakouts } from '../src/analysis/validation.ts'
import type { Bar } from '../src/levels.ts'

const fixture = JSON.parse(readFileSync(new URL('./fixtures/btcusdt-5m.json', import.meta.url), 'utf8'))
const market = analyzeMarket({ symbol: 'BTCUSDT', frame: '5m', bars: fixture.bars, now: Date.parse(fixture.fetchedAt) })
const source = market.setups[0]
const now = Date.parse(fixture.fetchedAt)
const row: ScanRow = {
  ...source, confirmed: true, status: 'READY', level: { ...source.level, breakTime: null, touches: 3, distancePct: 0.3 },
  direction: 'LONG', price: source.level.price, quoteVolume: 1000000, change: 1, freshUntil: now,
  checkedAt: now, compressionScore: 80, levelScore: 55, rvol: null,
  scenario: { ...source.scenario!, freeSpacePct: 1 },
}

test('Sniper applies inclusive thresholds, missing space, stale and lifecycle without early RVOL', () => {
  assert.equal(sniperStages([row], sniperDefaults, now).rows.length, 1)
  assert.equal(sniperStages([row], sniperDefaults, now + 1).rows.length, 0)
  const missing = { ...row, scenario: { ...row.scenario!, freeSpacePct: null } }
  assert.equal(sniperStages([missing], sniperDefaults, now).rows.length, 0)
  assert.equal(beforeBreakout({ ...row, livePrice: row.level.high * 1.01 }), false)
  assert.equal(beforeBreakout({ ...row, status: 'CONFIRMED' }), false)
  assert.equal(beforeBreakout({ ...row, confirmed: false }), false)
  assert.equal(decodeSniper({ minLevelScore: 400, minIndependentTouches: -1 }).minLevelScore, 100)
})

test('price tick is a floor on the ATR zone and quality shows unknown coverage', () => {
  const bars: Bar[] = fixture.bars.slice(0, 5)
  const pivot = { kind: 'high' as const, index: 0, confirmedAt: 3, time: bars[0].time, price: 1000000, atr: 2 }
  const [level] = horizontalLevels(bars, [2, 2, 2, 2, 2], [pivot], '5m', analysisConfig, 1)
  assert.equal(level.high - level.price, 1)
  assert.equal(level.createdAt, bars[3].time + 300)
  assert.equal(level.qualityFactors?.find((f) => f.name === 'stability')?.value, null)
  assert.ok(level.qualityCoverage! < 100)
})

test('one-close configuration requires the ATR buffer and threshold volume', () => {
  const bars = Array.from({ length: 30 }, (_, i) => ({
    time: i * 300, open: 100, high: 101, low: 99, close: 100, volume: 100,
  }))
  const pivot = { kind: 'high' as const, index: 1, confirmedAt: 4, time: bars[1].time, price: 104, atr: 1 }
  const impulse = { ...bars[29], open: 103, high: 106, close: 105.5, low: 102.9, volume: 200 }
  const run = (last: Bar) => horizontalLevels([...bars.slice(0, -1), last], bars.map(() => 1), [pivot], '5m', { ...analysisConfig, confirmCloses: 1 })[0]
  assert.equal(run(impulse).status, 'CONFIRMED')
  assert.equal(run({ ...impulse, volume: 100 }).status, 'BREAKOUT')
  assert.equal(run({ ...impulse, close: 104.3 }).status, 'BREAKOUT')
})

test('related frames group only when time and zone overlap', () => {
  const related = { ...row, frame: '15m', id: 'related', level: { ...row.level, id: 'related' } }
  const unrelated = { ...row, frame: '1D', id: 'daily', level: { ...row.level, id: 'daily' } }
  const groups = topSetups([row, related, unrelated], true, true)
  assert.equal(groups.length, 2)
  assert.deepEqual(groups[0].relatedFrames, ['5m', '15m'])
  assert.equal(topSetups([row, { ...related, updatedAt: row.updatedAt + 901 }], true, true).length, 2)
})

test('depth-trade matching recognizes actual trade evidence and resets on gaps', () => {
  const tracker = new DensityTracker(), book = new OrderBookSync()
  book.delta({ U: 1, u: 2, pu: 0, E: Date.now(), b: [], a: [] })
  book.snapshot({ lastUpdateId: 1, bids: [["99.9", "1"], ["99", "1"]], asks: [["100", "2000"], ["100.1", "1"], ["100.2", "1"], ["101", "1"]] })
  const first = book.view()
  const base = 1700000000000
  tracker.connect(base)
  tracker.observe(first, base + 1000)
  tracker.add(parseAggTrade({ e: 'aggTrade', a: 3, T: base + 1500, p: '100', q: '100', m: false })!)
  const second = tracker.observe({ ...first, asks: first.asks.filter(([price]) => price !== 100) }, base + 2000)
  assert.equal(second.removed[0].evidence, 'traded-at-price')
  assert.equal(second.removed[0].matched, 100)
  tracker.add({ id: 5, at: base + 2500, side: 'sell', quantity: 11, price: 99 })
  assert.equal(tracker.observe(first, base + 3000).rvol, null)
})

test('an illiquid book bridges the first post-snapshot delta by exact pu', () => {
  const book = new OrderBookSync()
  book.snapshot({ lastUpdateId: 100, bids: [['99', '1']], asks: [['101', '1']] })
  book.delta({ U: 112, u: 115, pu: 100, E: Date.now(), b: [['99', '2']], a: [] })
  assert.equal(book.ready, true)
  assert.equal(book.bids.get(99), 2)
  assert.throws(() => book.delta({ U: 120, u: 125, pu: 114, E: Date.now(), b: [], a: [] }), /sequence gap/)
})

test('research leaves empty precision unknown and counts ambiguous trades as failures', () => {
  const bars = Array.from({ length: 240 }, (_, i) => ({ time: i * 300, open: 100, high: 101, low: 99, close: 100, volume: 10 }))
  bars[201] = { ...bars[201], high: 110, low: 90 }
  const signal = { ...source, status: 'CONFIRMED' as const, direction: 'LONG' as const, price: 100,
    updatedAt: bars[200].time + 300, volatilityPct: 2, scenario: { ...source.scenario!, invalidation: 97 } }
  const report = validateBreakouts([signal], bars, '5m', 14)
  assert.equal(report.train.precision, null)
  assert.equal(report.test.ambiguous, 1)
  assert.equal(report.test.precision, 0)
  assert.equal(report.threshold, 0)
})
