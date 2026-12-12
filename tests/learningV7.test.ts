import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { shelfPressure, hasDirectionalSwings } from '../src/analysis/formations.ts'
import type { Pivot, Zone } from '../src/analysis/types.ts'
import { labelPattern, type Example, type Pattern } from '../src/learning/patterns.ts'
import { embargo, metrics, outcome, splitExamples } from '../src/learning/model.ts'
import { similar, simulateTrade, paperDefaults } from '../src/learning/research.ts'
import type { Bar } from '../src/levels.ts'

const at = 1800000000
const zone = { id: 'shelf', price: 99.8, low: 99.6, high: 100, kind: 'high', originalKind: 'high',
  touchTimes: [at - 1200, at - 1140, at - 780, at - 480, at - 240], frame: '5m' } as Zone
const pattern: Pattern = { id: 'target', symbol: 'BTCUSDT', frame: '5m', at, direction: 'LONG', boundary: 'horizontal',
  edge: 100, atr: 1, entry: 100.1, stop: 99.4, invalidation: 98, screenReady: true, geometry: zone, features: Array(34).fill(1) }
const minutes = (prices: number[] = []): Bar[] => Array.from({ length: 60 }, (_, i) => {
  const close = prices[i] ?? 99.7
  return { time: at + 60 * i, open: close, high: close + 0.05, low: close - 0.05, close, volume: 50, quoteVolume: 5000 }
})

test('horizontal shelves isolate independent attacks and directional pivots symmetrically', () => {
  const bars = minutes().map((bar) => ({ ...bar, time: bar.time - 3600 }))
  const pivots = [96, 98, 98.6, 99.2].map((price, i) => ({ time: at - [1500, 1020, 660, 360][i], price })) as Pivot[]
  const shelf = shelfPressure(zone, bars, pivots, 1, 60)!
  assert.equal(shelf.attacks, 4)
  assert.ok(shelf.cadenceRatio < 1)
  assert.equal(hasDirectionalSwings({ direction: 'LONG', anchors: shelf.swings } as never, 'LONG', 1), true)
  const mirrored = shelf.swings.map((p) => ({ ...p, price: 200 - p.price }))
  assert.equal(hasDirectionalSwings({ direction: 'SHORT', anchors: mirrored } as never, 'SHORT', 1), true)
  assert.equal(hasDirectionalSwings({ direction: 'LONG', anchors: mirrored } as never, 'LONG', 1), false)
})

test('outcomes use a full causal 1m window and stop takes priority inside ambiguous candles', () => {
  const bars = minutes([100.2, 101.5])
  bars[1] = { ...bars[1], low: 99.1, high: 104 }
  const example = labelPattern(pattern, bars)!
  assert.equal(example.outcomes[0].cross, 1)
  assert.equal(example.outcomes[0].success, null)
  assert.equal(example.outcomes[1].falseBreak, 2)
  assert.equal(example.outcomes[1].success, null)
  assert.equal(labelPattern(pattern, bars.slice(1)), undefined)
  assert.equal(labelPattern(pattern, bars.map((bar, i) => i === 4 ? { ...bar, time: bar.time + 1 } : bar)), undefined)
})

test('weak crossings stay in the archive but cannot become positive training labels', () => {
  const weak = { ...pattern, quality: { validity: 'weak' as const, reasons: ['contact-history' as const] }, screenReady: false }
  const crossing = labelPattern(weak, minutes([100.5, 102.5]))!
  assert.equal(crossing.result, 'missed')
  assert.equal(outcome(crossing, '10'), null)
  assert.equal(outcome(labelPattern(weak, minutes())!, '10'), 0)
  const valid = labelPattern({ ...pattern, quality: { validity: 'valid', reasons: [] } }, minutes([100.5, 102.5]))!
  assert.equal(outcome(valid, '10'), 1)
  assert.equal(outcome(labelPattern(pattern, minutes([100.5]))!, '10'), null)
})

test('validation purges overlaps and withholds complete markets', () => {
  const source = Array.from({ length: 240 }, (_, index) => ({ ...pattern, id: String(index),
    at: at + index * 900, symbol: ['AAAUSDT', 'BBBUSDT', 'CCCUSDT', 'DDDUSDT'][index % 4] } as Example))
  const split = splitExamples(source)
  assert.ok(split.train.every((row) => row.at + embargo < split.first && !split.unseen.includes(row.symbol)))
  assert.ok(split.validation.every((row) => row.at + embargo < split.second && !split.unseen.includes(row.symbol)))
  assert.ok(split.test.some((row) => split.unseen.includes(row.symbol)))
  assert.equal(metrics([{ p: 0.5, y: 1 }, { p: 0.5, y: 0 }]).prAuc, 0.5)
})

test('historical analogues require outcome maturity before the target decision', () => {
  const sample = labelPattern(pattern, minutes())!
  const rows = [{ ...sample, id: 'future', at: at + 60 }, { ...sample, id: 'immature', at: at - 100 },
    { ...sample, id: 'known', at: at - 3900 }, { ...sample, id: 'missing', at: at - 3600, features: Array(34).fill(null) }]
  assert.deepEqual(similar(pattern, rows).map((row) => row.row.id), ['known'])
})

test('virtual execution waits for a known close and prices fees after an adverse gap', () => {
  const bars = minutes([100.15, 100.2, 99.3])
  const example = labelPattern(pattern, bars)!
  const simulated = simulateTrade(example, { entry: 100.1, stop: 99.4, targets: [101, 102, 103], riskReward: 1.3, expectancy: .1, costsBps: 16 },
    { '10': .6 }, 'model', 1000, paperDefaults, [])!
  assert.equal(simulated.at, at + 60)
  assert.deepEqual(simulated.exits, ['Стоп'])
  assert.ok(simulated.pnl < 0)
})
