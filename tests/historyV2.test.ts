import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { SignalLedger, configHash } from '../src/analysis/journal.ts'
import { defaultExecution, simulate, performanceMetrics, toCSV } from '../src/analysis/backtest.ts'
import { analysisConfig } from '../src/analysis/config.ts'
import { analyzeMarket } from '../src/analysis/engine.ts'
import { readFileSync } from 'node:fs'
import { measureOutcome } from '../src/analysis/outcomes.ts'
import { horizontalLevels } from '../src/analysis/horizontal.ts'
const fixture = JSON.parse(readFileSync(new URL('./fixtures/btcusdt-5m.json', import.meta.url), 'utf8'))
const source = analyzeMarket({ symbol: 'BTCUSDT', frame: '5m', bars: fixture.bars, now: Date.parse(fixture.fetchedAt) }).setups[0]
test('journal snapshots are detached and status transitions append without repainting', () => {
  const ledger = new SignalLedger(), original = { ...source, status: 'BREAKOUT' as const }, first = ledger.ingest([original], analysisConfig, 100)
  original.price = 1
  assert.notEqual(first.snapshots[0].setup.price, 1)
  assert.equal(ledger.ingest([original], analysisConfig).events.length, 0)
  const next = ledger.ingest([{ ...original, status: 'CONFIRMED', updatedAt: source.updatedAt + 300 }], analysisConfig)
  assert.equal(next.snapshots.length, 0); assert.equal(next.events[0].from, 'BREAKOUT'); assert.equal(next.events[0].to, 'CONFIRMED')
  assert.equal(first.snapshots[0].setup.status, 'BREAKOUT')
  assert.equal(configHash({ b: 2, a: 1 }), configHash({ a: 1, b: 2 }))
  assert.equal(ledger.ingest([{ ...original, confirmed: false }], analysisConfig).events.length, 0)
})
test('trade simulation enters next open, uses SL first for ambiguous candles and charges costs', () => {
  const event = { ...source, direction: 'LONG' as const, status: 'BREAKOUT' as const, updatedAt: 1000, price: 100, volatilityPct: 1, level: { ...source.level, low: 99, high: 101 } }
  const bars = [{ time: 900, open: 100, high: 100, low: 100, close: 100, volume: 1 }, { time: 1200, open: 100, high: 104, low: 98, close: 101, volume: 2 }]
  const [trade] = simulate([event], bars, defaultExecution)
  assert.equal(trade.enteredAt, 1200); assert.equal(trade.reason, 'SL'); assert.ok(trade.net < trade.gross); assert.equal(trade.funding, null)
  assert.equal(trade.returns['15'], null); assert.equal(typeof trade.returns['5'], 'number')
  assert.equal(performanceMetrics([trade]).winRate, 0)
  assert.equal(performanceMetrics([]).profitFactor, null)
  assert.match(toCSV([{ note: 'a,"b"', value: null }]), /a,""b""/)
})
test('signal outcomes distinguish unavailable horizons and use future bars only for evaluation', () => {
  const ledger = new SignalLedger(), initial = { ...source, updatedAt: 1000, price: 100, direction: 'LONG' as const }
  const snapshot = ledger.ingest([initial], analysisConfig, 1000000).snapshots[0]
  const bars = [{ time: 1000, open: 100, high: 102, low: 99, close: 101, volume: 1 }]
  const result = measureOutcome(snapshot, bars, 1300000)
  assert.equal(result.horizonsPct['5'], 1); assert.equal(result.horizonsPct['15'], null)
  assert.equal(result.mfePct, 2); assert.equal(result.maePct, 1); assert.equal(result.complete, false)
  assert.equal(snapshot.setup.price, 100)
})
test('a wick plateau cannot rearm a touch until a whole candle leaves the zone', () => {
  const bars = Array.from({ length: 21 }, (_, i) => ({ time: 1000 + i * 300, open: 98, high: 100, low: 97, close: 98, volume: 100 }))
  const pivots = [{ index: 1, time: bars[1].time, confirmedAt: 4, kind: 'high' as const, price: 100, atr: 1 }]
  const plateau = horizontalLevels(bars, Array(21).fill(1), pivots, '5m')[0]
  assert.equal(plateau.touches, 0)
  assert.equal(plateau.touchHistory!.attacks.length, 1)
  assert.equal(plateau.touchHistory!.pending!.at, bars[1].time)
})
