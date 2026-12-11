import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { Bar } from '../src/levels.ts'
import { analyzeMarket, replaySignals, scoreFactors } from '../src/analysis/engine.ts'
import { analysisConfig as cfg } from '../src/analysis/config.ts'
import { atrSeries, confirmedPivots, validateBars } from '../src/analysis/math.ts'
import { horizontalLevels } from '../src/analysis/horizontal.ts'
import { detectCompression, detectConsolidation, detectPatterns, trendLines } from '../src/analysis/formations.ts'
import { decodeScannerSettings, matchesFilters } from '../src/analysis/scannerSettings.ts'
import type { Pivot, ScanRow, Trend, Zone } from '../src/analysis/types.ts'
import { readFileSync } from 'node:fs'

const epoch = 1700000100
function candles(values: number[], spread = 0.3): Bar[] {
  return values.map((close, i) => ({ time: epoch + i * 300, open: close, high: close + spread, low: close - spread, close, volume: 100 }))
}
function waves(count = 120) { return candles(Array.from({ length: count }, (_, i) => 100 + Math.sin(i * Math.PI / 6) * 3)) }
const analyze = (bars: Bar[], now = (bars.at(-1)!.time + 300) * 1000) => analyzeMarket({ symbol: 'TESTUSDT', frame: '5m', bars, now })
function resistance(): Zone { return { id: 'test', price: 104, low: 103.8, high: 104.2, kind: 'high', originalKind: 'high', createdAt: epoch, anchorTime: epoch, lastTouch: epoch + 100 * 300, touches: 4, reactions: 4, volumeRatio: 1, score: 85, status: 'APPROACHING', roleReversed: false, breakTime: null, confirmedAt: null, distancePct: 0.2, distanceATR: 0.5, frame: '5m' } }

test('confirmed pivots become available only after right-hand closed candles', () => {
  const bars = waves(80), atr = atrSeries(bars), pivots = confirmedPivots(bars, atr)
  assert.ok(pivots.length > 4)
  for (const p of pivots) {
    assert.equal(p.confirmedAt, p.index + cfg.pivotRadius)
    const prefix = bars.slice(0, p.confirmedAt)
    assert.equal(confirmedPivots(prefix, atrSeries(prefix)).some((x) => x.time === p.time && x.kind === p.kind), false)
  }
})
test('horizontal clusters count independent reactions and suppress nearby duplicates', () => {
  const report = analyze(waves())
  assert.ok(report.levels.length >= 2)
  const high = report.levels.find((z) => z.originalKind === 'high')!
  assert.ok(high.touches >= 5); assert.ok(high.reactions >= 4)
  assert.ok(high.low < high.price && high.high > high.price)
  assert.ok(high.createdAt > high.anchorTime)
  for (const z of report.levels) for (const other of report.levels) if (z !== other && z.kind === other.kind) assert.ok(Math.abs(z.price - other.price) > report.atr * cfg.zoneATR)
})
test('breakout, volume-confirmed role reversal, retest and failed breakout have explicit states', () => {
  const base = waves(100), a = atrSeries(base), pivots = confirmedPivots(base, a)
  const high = horizontalLevels(base, a, pivots, '5m').find((z) => z.originalKind === 'high')!
  const append = (prices: number[], highVolume = true) => [...base, ...candles(prices).map((b, i) => ({ ...b, time: base.at(-1)!.time + (i + 1) * 300, volume: highVolume ? 300 : 100 }))]
  const levels = (bars: Bar[]) => { const at = atrSeries(bars); return horizontalLevels(bars, at, confirmedPivots(bars, at), '5m').find((z) => z.id === high.id)! }
  assert.equal(levels(append([106])).status, 'BREAKOUT')
  const confirmed = levels(append([106, 107]))
  assert.equal(confirmed.status, 'CONFIRMED'); assert.equal(confirmed.kind, 'high'); assert.equal(confirmed.roleReversed, false)
  assert.equal(confirmed.confirmedAt, append([106, 107]).at(-1)!.time + 300)
  const retest = append([106, 107, high.price + 0.1]); retest.at(-1)!.low = high.price - 0.2
  assert.equal(levels(retest).status, 'RETEST')
  assert.equal(levels(retest).roleReversed, false)
  const defended = append([106, 107, high.high + 1]); defended.at(-1)!.low = high.price
  assert.equal(levels(defended).roleReversed, true)
  assert.equal(levels(append([106, 101])).status, 'FALSE_BREAKOUT')
  assert.notEqual(levels(append([106, 107], false)).status, 'CONFIRMED')
})
test('compression requires directional pivots and shrinking pullbacks, with bearish symmetry', () => {
  const bars = candles(Array.from({ length: 80 }, (_, i) => i < 40 ? 99 + Math.sin(i) * 2 : 103 - (80 - i) * 0.035 + Math.sin(i) * 0.1))
  const pivots: Pivot[] = [45, 55, 65].map((index, j) => ({ index, time: bars[index].time, confirmedAt: index + 3, kind: 'low', price: 100 + j, atr: 1 }))
  const compression = detectCompression(bars, Array(80).fill(1), pivots, resistance())!
  assert.equal(compression.direction, 'LONG'); assert.ok(compression.score >= 60)
  const mirrored = bars.map((b) => ({ ...b, open: 208 - b.open, close: 208 - b.close, high: 208 - b.low, low: 208 - b.high }))
  const support = { ...resistance(), kind: 'low' as const, originalKind: 'low' as const }
  const bearish = detectCompression(mirrored, Array(80).fill(1), pivots.map((p) => ({ ...p, kind: 'high', price: 208 - p.price })), support)!
  assert.equal(bearish.direction, 'SHORT'); assert.equal(bearish.score, compression.score)
  assert.ok(detectCompression(bars, Array(80).fill(1), [], resistance())!.score <= 40)
})
test('consolidation measures bounded range, duration and independent boundary touches', () => {
  const bars = candles(Array.from({ length: 80 }, (_, i) => 100 + Math.sin(i * Math.PI / 4)), 0.2)
  const range = detectConsolidation(bars, Array(80).fill(0.5), '5m')!
  assert.ok(range); assert.equal(range.bars, 40); assert.equal(range.minutes, 200)
  assert.ok(range.touchesHigh >= 2 && range.touchesLow >= 2); assert.equal(range.status, 'CONSOLIDATION')
  assert.equal(detectConsolidation(candles(Array.from({ length: 80 }, (_, i) => 100 + i)), Array(80).fill(0.5), '5m'), null)
})
test('robust trend lines reject lines cutting through candles', () => {
  const bars = candles(Array.from({ length: 100 }, (_, i) => 100 + i * 0.05 + Math.sin(i * Math.PI / 6)))
  const atr = atrSeries(bars), pivots = confirmedPivots(bars, atr)
  const trends = trendLines(bars, atr, pivots)
  assert.ok(trends.length > 0); assert.ok(trends.every((t) => t.touches >= 2 && t.normalizedSlope > 0))
  const broken = bars.map((b, i) => i > 60 ? { ...b, high: b.high + 20, low: b.low + 20, open: b.open + 20, close: b.close + 20 } : b)
  assert.equal(trendLines(broken, Array(100).fill(1), pivots).some((t) => t.kind === 'high'), false)
})
test('pattern geometry classifies ascending, descending and symmetrical triangles', () => {
  const bars = waves(), base: Trend = { id: 'h', kind: 'high', from: bars[40].time, to: bars.at(-1)!.time, startPrice: 110, endPrice: 110, slope: 0, normalizedSlope: 0, touches: 4, violations: 0, score: 80 }
  const low: Trend = { ...base, id: 'l', kind: 'low', startPrice: 95, endPrice: 103, slope: 0.1, normalizedSlope: 0.1 }
  assert.equal(detectPatterns(bars, [base, low], 1)[0]?.type, 'Висхідний трикутник')
  const descending = { ...base, startPrice: 118, endPrice: 110, slope: -0.1, normalizedSlope: -0.1 }
  assert.equal(detectPatterns(bars, [descending, { ...low, startPrice: 103, slope: 0, normalizedSlope: 0 }], 1)[0]?.type, 'Низхідний трикутник')
  assert.equal(detectPatterns(bars, [descending, low], 1)[0]?.type, 'Симетричний трикутник')
})
test('missing, duplicate, invalid and short OHLCV never generate setups', () => {
  assert.equal(analyze(waves(20)).setups.length, 0)
  const bars = waves(); bars[20].close = NaN
  assert.ok(analyze(bars).issues.length); assert.equal(analyze(bars).setups.length, 0)
  const gap = waves().filter((_, i) => i !== 30)
  assert.ok(analyze(gap).issues.includes('Пропуски історії')); assert.equal(analyze(gap).setups.length, 0)
  assert.ok(validateBars([...waves(), waves()[0]], 300).length)
  const missing = waves(); delete (missing[20] as Partial<Bar>).volume
  assert.deepEqual(analyze(missing).issues, ['Некоректні OHLCV'])
})
test('closed results cannot change because of future or unfinished candles', () => {
  const bars = waves(100), now = (bars[79].time + 300) * 1000
  const prefix = analyze(bars.slice(0, 80), now), future = analyze(bars, now)
  assert.deepEqual(future.levels, prefix.levels); assert.deepEqual(future.setups, prefix.setups)
  const forming = { ...bars[80], close: 200, high: 201 }
  const withForming = analyze([...bars.slice(0, 80), forming], now + 1000)
  assert.deepEqual(withForming.setups, prefix.setups)
  assert.ok(withForming.provisional.every((s) => !s.confirmed))
})
test('replay emits only causal status transitions and preserves past signals on append', () => {
  const bars = waves(95), input = { symbol: 'TESTUSDT', frame: '5m', bars }
  const early = replaySignals({ ...input, bars: bars.slice(0, 85) }), all = replaySignals(input)
  assert.ok(all.length > 0)
  assert.deepEqual(all.filter((s) => s.updatedAt <= bars[84].time + 300), early)
  for (const s of all) assert.ok(s.level.createdAt <= s.updatedAt)
})
test('scores normalize configured weights and do not invent missing confluence', () => {
  const scored = scoreFactors({ level: 100, compression: 100, distance: 100, volume: 100, volatility: 100, confluence: null })
  assert.equal(scored.score, 69); assert.equal(scored.factors.at(-1)!.value, null)
  assert.equal(scoreFactors({ level: 100, compression: 100, distance: 100, volume: 100, volatility: 100, confluence: 100 }).score, 77)
  assert.equal(scoreFactors({ level: 100, compression: 100, distance: 100, volume: 100, volatility: 100, confluence: 100, liquidity: 100, freeSpace: 100, marketContext: 100, flow: 100 }).score, 100)
})
test('scanner settings recover from invalid storage and filters apply deterministic thresholds', () => {
  assert.deepEqual(decodeScannerSettings({ frames: ['bogus'], distance: -1 }).frames, ['5m'])
  const settings = decodeScannerSettings({ volume: 5, direction: 'LONG', favoritesOnly: true })
  const s = analyze(waves()).setups[0]
  assert.ok(s)
  const row: ScanRow = { ...s, direction: 'LONG', quoteVolume: 6e6, checkedAt: Date.now(), change: 1, level: { ...s.level, distancePct: 1 } }
  assert.equal(matchesFilters(row, settings, ['TESTUSDT']), true)
  assert.equal(matchesFilters(row, settings, []), false)
})

test('real Binance BTCUSDT history is valid and scores remain bounded and causal', () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/btcusdt-5m.json', import.meta.url), 'utf8'))
  const report = analyze(fixture.bars, Date.parse(fixture.fetchedAt))
  assert.deepEqual(report.issues, []); assert.ok(report.levels.length > 0)
  assert.ok(report.atr > 0 && report.bars >= 400)
  for (const setup of report.setups) {
    assert.ok(setup.breakoutScore >= 0 && setup.breakoutScore <= 100)
    assert.ok(setup.level.createdAt <= setup.updatedAt)
    assert.ok(setup.updatedAt * 1000 <= Date.parse(fixture.fetchedAt))
  }
  const prefix = fixture.bars.slice(0, 180), decision = (prefix.at(-1).time + 300) * 1000
  assert.deepEqual(analyze(fixture.bars, decision).setups, analyze(prefix, decision).setups)
  assert.equal(new Set(report.setups.map((s) => s.id)).size, report.setups.length)
})

test('support breakout and role reversal mirror resistance without extra signals', () => {
  const base = waves(100), extended = [...base, ...candles([94, 93]).map((b, i) => ({ ...b, time: base.at(-1)!.time + (i + 1) * 300, volume: 300 }))]
  const report = analyze(extended)
  const brokenSupport = report.levels.find((z) => z.originalKind === 'low' && z.status === 'CONFIRMED')
  assert.ok(brokenSupport); assert.equal(brokenSupport.kind, 'low'); assert.equal(brokenSupport.roleReversed, false)
})

test('higher timeframe candles beyond decision time cannot change confluence', () => {
  const bars = waves(120), now = (bars.at(-1)!.time + 300) * 1000
  const higherBars = candles(Array.from({ length: 100 }, (_, i) => 100 + Math.sin(i * Math.PI / 6) * 3)).map((b, i) => ({ ...b, time: epoch - 80 * 3600 + i * 3600 }))
  const safe = higherBars.filter((b) => (b.time + 3600) * 1000 <= now)
  const first = analyzeMarket({ symbol: 'TESTUSDT', frame: '5m', bars, higherBars: safe, higherFrame: '1H', now })
  const future = analyzeMarket({ symbol: 'TESTUSDT', frame: '5m', bars, higherBars, higherFrame: '1H', now })
  assert.deepEqual(first.setups, future.setups)
})
