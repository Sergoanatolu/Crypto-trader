import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { analysisConfig as cfg } from '../src/analysis/config.ts'
import { analyzeMarket } from '../src/analysis/engine.ts'
import { collectBreakouts } from '../src/analysis/breakoutList.ts'
import { hunterDefaults, qualifies, scannerHunterDefaults, scannerLevel } from '../src/analysis/hunter.ts'
import { minutePressure } from '../src/analysis/weeklyPressure.ts'
import { structureFromFive, structureWindows } from '../src/analysis/weeklyStructure.ts'
import { testedLevel, weeklyContacts } from '../src/analysis/weeklyTests.ts'
import { PreBreakoutMonitor, radarDefaults, scannerRadarDefaults } from '../src/analysis/preBreakout.ts'
import { approachBase, priorBreaks, selectionDefaults, selectionEvidence } from '../src/analysis/breakoutSelection.ts'
import { scenario } from '../src/analysis/context.ts'
import { SignalStability } from '../src/analysis/signalStability.ts'
import type { ScanRow } from '../src/analysis/types.ts'

const data = JSON.parse(readFileSync(new URL('./fixtures/weekly-btcusdt.json', import.meta.url), 'utf8'))
const unpack = ([time, open, high, low, close, volume, quoteVolume, takerBuyVolume]: number[]) =>
  ({ time, open, high, low, close, volume, quoteVolume, takerBuyVolume })
const bars = (data.bars as number[][]).map(unpack), minutes = (data.minutes as number[][]).map(unpack)
const at = Number(data.at), id = '5m:low:1795328700'
const snapshot = (end: number) => structureFromFive(bars, end, data.tickSize, cfg)!
const report = (end: number) => analyzeMarket({ symbol: data.symbol, frame: '5m', now: end * 1000,
  bars: bars.filter((bar) => bar.time < end).slice(-cfg.history), weekly: snapshot(end), tickSize: data.tickSize,
  earlyTracking: true, structureWindows, hunterPolicy: hunterDefaults })
const setup = report(at).setups.find((item) => item.level.id === id)!

test('a chart support remains valid but does not enter the breakout list without a signal', () => {
  const row: ScanRow = { ...setup, checkedAt: at * 1000, quoteVolume: NaN, change: NaN, weeklyRequired: true }
  const check = (patch: Partial<ScanRow>) => scannerLevel({ ...row, ...patch }, scannerHunterDefaults, cfg, at * 1000)
  assert.equal(check({}), true)
  assert.equal(collectBreakouts({ btc: [row] }, new Map(), scannerHunterDefaults, scannerRadarDefaults, at * 1000, new Map()).rows.length, 0)
  assert.deepEqual(setup.weeklyContext?.higherFrames, ['15m', '1H'])
  assert.equal(check({ weeklyContext: undefined }), false)
  assert.equal(check({ livePrice: setup.level.price }), false)
  const history = setup.level.touchHistory!
  assert.equal(check({ level: { ...setup.level, touchHistory: { ...history, valid: history.valid.slice(0, 2) } } }), false)
  assert.equal(check({ level: { ...setup.level, swept: true } }), false)
  assert.equal(scannerLevel(row, { ...scannerHunterDefaults, minTouches: 4 }, cfg, at * 1000), false)
  const rules = selectionEvidence(row, selectionDefaults)
  assert.equal(rules.higher.length, 2)
  assert.ok(rules.rejected.includes('no-base'))
  assert.ok(selectionEvidence({ ...row, weeklyContext: undefined }, selectionDefaults).rejected.includes('no-higher-level'))
  const event = { price: setup.price, at: at * 1000, symbol: row.symbol, source: 'replay' as const }
  const result = new PreBreakoutMonitor().observe(row, event, undefined, event.at, scannerHunterDefaults, scannerRadarDefaults)!
  assert.ok(result.observation.rejected.includes('ticker-unavailable'))
  assert.ok(result.observation.rejected.includes('no-base'))
  assert.equal(qualifies(row, scannerHunterDefaults, event.at), null)
})

test('history of prior breaks uses only resolved candles and never changes the touch count', () => {
  const level = snapshot(at).levels.find((z) => z.id === '5m:low:1795465500')!
  const index = bars.findIndex((b) => b.time + 300 === level.breakTime)
  const event = { index, zone: level }
  const atr = bars.map((b) => b.high - b.low)
  assert.deepEqual(priorBreaks([event], bars.slice(0, index + 3), atr), [])
  const resolved = priorBreaks([event], bars.slice(0, index + 4), atr)
  assert.equal(resolved.length, 1)
  assert.deepEqual(priorBreaks([event, event], bars, atr), resolved)
  assert.equal(resolved[0].direction, 'SHORT')
  assert.equal(resolved[0].major, true)
  assert.equal(approachBase(minutes.slice(-5), setup.level, 0), 0)
  assert.ok(setup.weeklyContext!.previousBreaks!.every((b) => b.at + 1200 <= at))
})

test('BTC weekly support survives the 499-candle boundary, with three reactions and one pending attack', () => {
  assert.equal(snapshot(at).fiveMinuteCount, 2016)
  assert.equal(setup.direction, 'SHORT')
  assert.equal(setup.level.price, 58943)
  assert.deepEqual(setup.level.touchTimes, [1795328700, 1795572300, 1795581600])
  assert.ok(setup.level.anchorTime < at - cfg.history * 300)
  assert.equal(setup.level.touchHistory?.pending?.at, 1795584900)
  assert.equal(setup.level.touches, 3)
  assert.equal(setup.level.touchHistory?.attacks.length, 4)
  assert.equal(report(at).setups.filter((row) => row.level.price === 58943).length, 1)
  for (const touch of setup.level.touchHistory!.valid) assert.equal(bars.find((b) => b.time === touch.at)?.low, touch.price)
})

test('a third wick needs a closed reaction and cannot be retroactively added to the radar', () => {
  const before = 1795582500, after = 1795582800
  const level = snapshot(before).levels.find((zone) => zone.id === id)!
  assert.equal(level.touches, 2)
  assert.equal(level.touchHistory?.pending?.at, 1795581600)
  assert.equal(report(before).setups.some((row) => row.level.id === id), false)
  const confirmed = report(after).setups.find((row) => row.level.id === id)!
  assert.equal(confirmed.level.touches, 3)
  assert.equal(confirmed.level.touchHistory?.valid.at(-1)?.confirmedAt, after)
  assert.deepEqual(confirmed.level.touchHistory?.valid, setup.level.touchHistory?.valid)
  assert.equal(confirmed.level.price, setup.level.price)
  assert.equal(weeklyContacts(setup.level, before, 168).length, 2)
  assert.equal(weeklyContacts(setup.level, setup.level.anchorTime + 168 * 3600 + 1, 168).length, 2)
  assert.equal(structureFromFive(bars.filter((bar) => bar.time < at).slice(-2015), at), undefined)
  assert.equal(structureFromFive(bars.filter((_, i) => i !== 1800), at), undefined)
})

test('BTC LONG needs two observations, exits at the first wick crossing and becomes a false breakout on the next close', () => {
  const start = Number(data.longAt), tape = (data.longMinutes as number[][]).map(unpack)
  const parent = report(start)
  const levelId = '5m:high:1796007000'
  const candidate = parent.setups.find((item) => item.level.id === levelId)!
  assert.equal(candidate.direction, 'LONG')
  assert.deepEqual(candidate.level.touchTimes, [1796007000, 1796015100, 1796096700])
  const row = { ...candidate, checkedAt: start * 1000, change: 0, tickSize: data.tickSize, weeklyRequired: true,
    takerImbalance: parent.takerImbalance, quoteVolume: bars.filter((bar) => bar.time < start).slice(-288).reduce((s, b) => s + b.quoteVolume, 0) }
  const monitor = new PreBreakoutMonitor()
  const quote = (end: number) => {
    const bar = tape.find((point) => point.time === end - 60)!
    return { symbol: row.symbol, price: bar.close, at: end * 1000, source: 'replay' as const,
      wick: { time: bar.time * 1000, high: bar.high, low: bar.low } }
  }
  const observe = (end: number) => monitor.observe(minutePressure(row, tape, end, structureWindows, cfg),
    quote(end), quote(end - 60), end * 1000, hunterDefaults, radarDefaults)!.observation
  assert.ok(observe(start + 120).rejected.includes('stability-pending'))
  const early = observe(start + 180)
  assert.equal(early.stage, 'IMMINENT')
  assert.ok(quote(start + 180).price < candidate.level.price)
  const at = (start + 180) * 1000
  const warning: ScanRow = { ...row, status: 'IMMINENT', radar: early, livePrice: quote(start + 180).price }
  const list = (items: ScanRow[], now = at) => collectBreakouts({ btc: items }, new Map(), hunterDefaults, radarDefaults, now, new Map())
  assert.equal(list([warning]).early, 1)
  assert.equal(list([warning, warning]).duplicates, 1)
  assert.equal(list([warning], early.validUntil + 1).rows.length, 0)
  assert.equal(list([{ ...warning, firstCrossAt: at - 1 }]).rows.length, 0)
  assert.equal(list([{ ...warning, livePrice: candidate.level.price }]).rows.length, 0)
  assert.equal(collectBreakouts({ btc: [warning] }, new Map(), scannerHunterDefaults, scannerRadarDefaults, at, new Map()).early, 0)
  assert.ok(observe(start + 240).rejected.includes('wrong-side'))
  assert.equal(observe(start + 300).stage, 'CROSSED')
  assert.ok(observe(start + 360).rejected.includes('already-crossed'))
  const broken = snapshot(start + 300).levels.find((level) => level.id === levelId)!
  assert.equal(broken.status, 'BREAKOUT')
  assert.equal(snapshot(start + 600).levels.find((level) => level.id === levelId)?.status, 'FALSE_BREAKOUT')
  assert.equal(broken.price, candidate.level.price)
  assert.equal(candidate.level.breakTime, null)
})

test('an active weekly level cannot be admitted once swept or with fewer tests than requested', () => {
  const level = setup.level
  assert.ok(testedLevel(level, at, 168, cfg, 3, 6))
  assert.equal(testedLevel(level, at, 168, cfg, 4, 6), false)
  assert.equal(testedLevel({ ...level, swept: true }, at, 168, cfg, 3, 6), false)
  const broken = snapshot(at).levels.find((zone) => zone.id === '5m:low:1795465500')!
  assert.equal(broken.breakTime, 1795485900)
  assert.equal(broken.breakMark?.price, bars.find((b) => b.time === broken.breakTime! - 300)?.close)
  assert.ok(weeklyContacts(broken, at, 168).every((t) => t.confirmedAt <= broken.breakTime! - 300))
  const row = { ...setup, level: broken, status: 'CONFIRMED', freshUntil: at * 1000 + 1000 } as ScanRow
  assert.equal(qualifies(row, hunterDefaults, at * 1000), null)
})

test('a locked weekly signal keeps its original coordinates when its anchor has left the local candle cache', () => {
  const start = 1795582800
  const early = report(start).setups.find((item) => item.level.id === id)!
  const tape = bars.filter((bar) => bar.time < at).slice(-cfg.history)
  const row = { ...early, checkedAt: start * 1000, change: 0, quoteVolume: NaN }
  const state = new SignalStability()
  const lock = state.accept(row, start * 1000, cfg, start, row.price)!
  assert.ok(lock.boundary.anchorTime < tape[0].time)
  const original = structuredClone(lock.initial)
  state.refreshTouches(lock, tape, [], cfg, setup.level)
  assert.deepEqual(lock.initial, original)
  assert.equal(lock.boundary.price, early.level.price)
  assert.equal(lock.boundary.touches, 3)
  assert.equal(lock.boundary.touchHistory?.pending?.at, 1795584900)
  assert.deepEqual(lock.boundary.touchHistory?.valid, original.level.touchHistory?.valid)
})

test('minute pressure is causal, refuses gaps and distinguishes approach attempts from weekly contacts', () => {
  const current = minutePressure(setup, minutes, at, structureWindows, cfg)
  assert.deepEqual(current, minutePressure(setup, minutes.slice(0, -1), at, structureWindows, cfg))
  assert.equal(minutePressure(setup, minutes.filter((_, i) => i !== 155), at, structureWindows, cfg).structure, null)
  assert.equal(current.structure?.evidence?.recentAttacks, 4)
  assert.equal(current.level.touches, 3)
  const depths = current.structure!.evidence!.pullbacks
  assert.ok(depths.length === 3 && depths[0] > depths[1] && depths[1] > depths[2])
  const row = { ...current, checkedAt: at * 1000, change: 0, quoteVolume: NaN, weeklyRequired: true }
  const quote = { symbol: row.symbol, price: minutes.at(-2)!.close, at: at * 1000, source: 'replay' as const }
  const result = new PreBreakoutMonitor().observe(row, quote, undefined, quote.at, hunterDefaults, radarDefaults)!
  assert.ok(result.observation.rejected.includes('not-approaching'))
  assert.equal(result.observation.nearEligible, false)
})

test('projected extensions of the same tests cannot block a horizontal level without an observed obstacle', () => {
  const level = setup.level, lower = snapshot(at).levels.find((zone) => zone.id === '5m:low:1795465500')!
  const step = 2 * (level.high - level.low)
  const projected = { ...level, id: 'projection', projection: { at: at - 300, until: at + 300, perSecond: -step / 300, geometry: 90 } }
  assert.equal(scenario(setup, [projected]).target, null)
  const long = { ...setup, direction: 'LONG' as const, level: snapshot(at).levels.find((zone) => zone.id === '5m:high:1795547700')! }
  const obstacle = snapshot(at).levels.find((zone) => zone.id === '5m:high:1795458300')!
  assert.equal(scenario(long, [lower, obstacle]).target, obstacle.low)
})
