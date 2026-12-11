import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { cvdSeries, alignedContext, scenario, detectSweep } from '../src/analysis/context.ts'
import { OrderBookSync } from '../src/market/orderBookSync.ts'
import { finite } from '../src/market/analytics.ts'
import { analyzeMarket } from '../src/analysis/engine.ts'
import { readFileSync } from 'node:fs'
import { enrichSetup, type LiveFacts } from '../src/market/facts.ts'
import { analysisConfig } from '../src/analysis/config.ts'
import { relativeVolume } from '../src/analysis/math.ts'
import { historicalRegime } from '../src/analysis/backtest.ts'
const fixture = JSON.parse(readFileSync(new URL('./fixtures/btcusdt-5m.json', import.meta.url), 'utf8'))
test('zero-volume RVOL is unavailable and future bars cannot change the historical regime', () => {
  assert.equal(relativeVolume(fixture.bars.slice(0, 30).map((b: Record<string, number>) => ({ ...b, volume: 0 }))), null)
  const at = fixture.bars[70].time
  assert.equal(historicalRegime(fixture.bars, at, '5m'), historicalRegime(fixture.bars.slice(0, 70), at, '5m'))
  assert.equal(historicalRegime(fixture.bars.slice(0, 10), at, '5m'), 'N/A')
})
test('CVD uses base taker volume and preserves unavailable data as N/A', () => {
  const bars = fixture.bars.slice(0, 3).map((b: Record<string, number>, i: number) => ({ ...b, volume: 10, takerBuyVolume: [7, 3, undefined][i] }))
  const values = cvdSeries(bars)
  assert.equal(values[0].delta, 4); assert.equal(values[1].cvd, 0); assert.equal(values[2].cvd, null)
  assert.equal(finite(undefined), null); assert.equal(finite(null), null); assert.equal(finite('0'), 0)
})
test('correlation aligns timestamps and scenario does not invent a target', () => {
  const bars = fixture.bars
  const context = alignedContext(bars, bars)
  assert.ok(Math.abs(context.correlation! - 1) < 1e-10); assert.equal(context.relativeStrengthPct, 0)
  assert.equal(alignedContext(bars, []).correlation, null)
  const setup = analyzeMarket({ symbol: 'BTCUSDT', frame: '5m', bars, now: Date.parse(fixture.fetchedAt) }).setups[0]
  const result = scenario(setup, [])
  assert.equal(result.target, null); assert.equal(result.riskReward, null); assert.equal(result.freeSpacePct, null); assert.equal(result.atrTargets.length, 3)
  assert.equal(detectSweep(bars.slice(0, 10)), null)
})
test('book buffers before snapshot, bridges futures IDs and rejects sequence gaps', () => {
  const book = new OrderBookSync(50)
  book.delta({ U: 99, u: 101, pu: 98, E: 1000, b: [['100', '2']], a: [] })
  book.snapshot({ lastUpdateId: 100, bids: [['100', '1'], ['98', '1']], asks: [['102', '1'], ['104', '1']] })
  assert.equal(book.ready, true); assert.equal(book.bids.get(100), 2)
  const view = book.view(1); assert.ok(view.complete); assert.ok(view.imbalance! > 0)
  book.delta({ U: 102, u: 103, pu: 101, E: 1100, b: [['100', '0']], a: [] })
  assert.equal(book.bids.has(100), false); assert.equal(book.walls.at(-1)!.execution, 'unknown')
  assert.throws(() => book.delta({ U: 105, u: 106, pu: 104, E: 1200, b: [], a: [] }), /gap/)
  assert.equal(book.ready, false)
})
test('sparse far-away deltas do not pretend to cover unknown book depth', () => {
  const book = new OrderBookSync()
  book.snapshot({ lastUpdateId: 100, bids: [['100', '1'], ['99.8', '1']], asks: [['100.2', '1'], ['100.4', '1']] })
  book.delta({ U: 99, u: 101, pu: 98, E: 1000, b: [['90', '100']], a: [['110', '100']] })
  const view = book.view(1)
  assert.equal(view.complete, false); assert.ok(view.rangePct < 0.4); assert.equal(view.requestedRangePct, 1)
})
test('live scoring cannot use facts arriving after a historical decision or expired observations', () => {
  const setup = analyzeMarket({ symbol: 'BTCUSDT', frame: '5m', bars: fixture.bars, now: Date.parse(fixture.fetchedAt) }).setups[0]
  const facts: LiveFacts = { symbol: 'BTCUSDT', analytics: { availableAt: 5000, oi: 100, oiTime: 4500, oiChangePer5m: .1, oiIntervalMinutes: 5, cvdImbalance: .5, relativeStrengthPct: .2, correlation: .8, fundingRate: .0001, nextFundingAt: 100000, source: 'test observations' }, book: { availableAt: 5000, receivedAt: 4900, rangePct: .1, complete: true, bidNotional: 1e6, askNotional: 1e6, source: 'test book' } }
  const early = enrichSetup(setup, facts, analysisConfig, 4000)
  assert.equal(early.factors.find((f) => f.name === 'liquidity')!.value, null)
  const available = enrichSetup(setup, facts, analysisConfig, 6000)
  assert.ok(available.factors.find((f) => f.name === 'liquidity')!.value! > 0)
  assert.ok(available.coveragePct! > setup.coveragePct!)
  const expired = enrichSetup(available, facts, analysisConfig, 120000)
  assert.equal(expired.factors.find((f) => f.name === 'flow')!.value, null)
  assert.equal(expired.marketFacts, undefined)
})
