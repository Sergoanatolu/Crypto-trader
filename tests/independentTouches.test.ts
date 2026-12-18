import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { analysisConfig } from '../src/analysis/config.ts'
import { detectorConfig, detectTouches, touchTolerance, touchATRSeries, type TouchModel } from '../src/analysis/touches.ts'
import { decodeScannerSettings, defaultHunterGeometry, hunterGeometryKey, readHunterGeometry } from '../src/analysis/scannerSettings.ts'
import type { Bar } from '../src/levels.ts'

const step = 300, start = 1700000000
const at = (i: number) => start + i * step
const candle = (i: number, high: number, close = high - 0.1): Bar =>
  ({ time: at(i), high, close, open: close, low: close - 0.1, volume: 1 })
const cfg = detectorConfig(analysisConfig)
const fixed: TouchModel = { kind: 'high', width: 0.25, knownAt: at(0), center: () => 100 }
const run = (bars: Bar[], model = fixed, tick = 0, policy = cfg) =>
  detectTouches(bars, bars.map(() => 1), 0, model, policy, tick, step)

test('nearby highs outside the adaptive band never start a test', () => {
  const bars = [99.64, 99.73, 99.74, 98.9, 99.73, 98.8].map((high, i) => candle(i, high))
  assert.deepEqual(run(bars), { valid: [], attacks: [], pending: undefined })
  assert.equal(touchTolerance(0.1, 0.5, cfg), 0.5)
  assert.equal(run([candle(0, 99.6), candle(1, 98.9)], { ...fixed, width: 0.5 }, 0.5).valid.length, 1)
  assert.equal(run([candle(0, 99.6), candle(1, 98.9)], fixed, 0.5).valid.length, 0)
})

test('adjacent wicks are one ongoing cluster and a closed reaction confirms only at its close', () => {
  const bars = [candle(0, 99.97), candle(1, 100), candle(2, 99.83), candle(3, 98.9)]
  const pending = run(bars.slice(0, 3))
  assert.deepEqual(pending.attacks, [at(0)])
  assert.deepEqual(pending.pending, { at: at(0), price: 99.97 })
  assert.equal(pending.valid.length, 0)
  const result = run(bars)
  assert.equal(result.pending, undefined)
  assert.equal(result.valid[0].at, at(0))
  assert.equal(result.valid[0].confirmedAt, at(4))
})

test('weak reactions and premature returns cannot inflate independent contact counts', () => {
  const policy = { ...cfg, independentBars: 3, reaction: 0.9 }
  const bars = [candle(0, 100), candle(1, 99.21, 99.19), candle(2, 100), candle(3, 98.65),
    candle(4, 98.7), candle(5, 100), candle(6, 98.7)]
  const result = run(bars, fixed, 0, policy)
  assert.deepEqual(result.attacks, [at(0), at(2), at(5)])
  assert.deepEqual(result.valid.map((item) => item.at), [at(5)])
})

test('independent long and short tests confirm symmetrically with immutable actual prices', () => {
  const bars = [100.03, 98.83, 98.6, 100, 98.87, 98.48, 99.91, 98.6].map((level, i) => candle(i, level))
  const complete = run(bars)
  const mirror = bars.map((bar) => ({ ...bar, high: 200 - bar.low, low: 200 - bar.high, open: 200 - bar.open, close: 200 - bar.close }))
  const short = run(mirror, { ...fixed, kind: 'low' })
  assert.deepEqual(complete.valid.map((item) => item.at), [at(0), at(3), at(6)])
  assert.deepEqual(short.valid.map((item) => item.at), [at(0), at(3), at(6)])
  assert.deepEqual(run(bars.slice(0, 5)).valid, complete.valid.slice(0, 2))
})

test('a sloped level counts real wick contacts and requires a move in price', () => {
  const line = (time: number) => 100 + (time - start) / step * 0.1
  const bars = [100.02, 99, 99, 100.28, 98.95, 99, 100.62, 99.25].map((high, i) => candle(i, high))
  const observed = run(bars, { ...fixed, center: line, knownAt: at(4) })
  assert.deepEqual(observed.valid.map((item) => item.price), [100.02, 100.28, 100.62])
  assert.deepEqual(observed.valid.map((item) => item.confirmedAt), [at(4), at(5), at(8)])
  const drifting = run([candle(0, 100, 99.99), candle(1, 100, 99.99), candle(2, 100, 99.99)],
    { ...fixed, center: (time) => 100 + (time - start) / step })
  assert.equal(drifting.valid.length, 0)
  assert.equal(drifting.attacks.length, 0)
})

test('overshoots and gaps do not act as touch or reaction confirmation', () => {
  const overshoot = run([candle(0, 100.5), candle(1, 99.95), candle(2, 98.8)])
  assert.equal(overshoot.valid.length, 0)
  assert.equal(overshoot.attacks.length, 0)
  assert.equal(run([candle(0, 100), candle(2, 98.6)]).valid.length, 0)
})

test('rolling ATR produces the same threshold after a warm-up candle window', () => {
  const bars = Array.from({ length: 60 }, (_, i) => candle(i, 100 + (i % 7) * .1))
  const full = touchATRSeries(bars, 14)
  const trimmed = touchATRSeries(bars.slice(20), 14)
  assert.ok(Math.abs(full[50] - trimmed[30]) < 1e-12)
})

test('user-adjustable thresholds are bounded and survive settings decode', () => {
  const config = decodeScannerSettings({ config: { zoneATR: .31, touchTickMultiplier: 11, touchDepartureATR: .7,
    touchReactionATR: .65, independentBars: 7, touchGeometry: 4 } }).config
  assert.deepEqual(detectorConfig(config), { zoneATR: .31, touchTickMultiplier: 11, touchDepartureATR: .7, reaction: .65, independentBars: 7 })
  assert.equal(config.touchGeometry, 1)
  assert.equal(decodeScannerSettings({ config: { history: 1, touchATRPeriod: 90 } }).config.touchATRPeriod, 59)
})

test('scanner spacing treats clustered tests as one but keeps separated returns', () => {
  const policy = detectorConfig(defaultHunterGeometry)
  const clustered = [100, 98.9, 99, 100, 98.9, 99, 100, 98.9].map((high, i) => candle(i, high))
  assert.equal(run(clustered).valid.length, 3)
  assert.deepEqual(run(clustered, fixed, 0, policy).valid.map((touch) => touch.at), [at(0)])
  const separated = Array.from({ length: 26 }, (_, i) => candle(i, i % 12 === 0 ? 100 : 98.9))
  assert.deepEqual(run(separated, fixed, 0, policy).valid.map((touch) => touch.at), [at(0), at(12), at(24)])
  const noDeparture = Array.from({ length: 26 }, (_, i) => candle(i, i % 12 === 0 ? 100 : 99.55))
  assert.equal(run(noDeparture, fixed, 0, policy).valid.length, 0)
})

test('scanner upgrades the old default and preserves custom and newly saved intervals', () => {
  const v4 = 'breakout-hunter-geometry-v4'
  const read = (values: Record<string, unknown>) =>
    readHunterGeometry({ getItem: (key) => key in values ? JSON.stringify(values[key]) : null })
  assert.equal(read({}).independentBars, 12)
  const upgraded = read({ [v4]: { independentBars: 3, zoneATR: 0.4 } })
  assert.equal(upgraded.independentBars, 12)
  assert.equal(upgraded.zoneATR, 0.4)
  assert.equal(read({ [v4]: { independentBars: 8 } }).independentBars, 8)
  assert.equal(read({ [hunterGeometryKey]: { independentBars: 3 } }).independentBars, 3)
})
