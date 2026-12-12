import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { ScanRow } from '../src/analysis/types.ts'
import { grade, hunterDefaults, qualifies } from '../src/analysis/hunter.ts'
import { boundaryDistance, closedRadarStatus, crossedInBars, decodeRadar, episodeId, monitorCadence, PreBreakoutMonitor, priorImpulse, radarDefaults } from '../src/analysis/preBreakout.ts'
import { leadInterval } from '../src/analysis/radarEvaluation.ts'
import { scenario } from '../src/analysis/context.ts'
import { summarizeRadar } from '../src/analysis/radarJournal.ts'

const time = 1700001000000
const settings = { ...hunterDefaults, freeSpace: 0, readiness: 70 }
const candidate = (direction: ScanRow['direction'] = 'LONG'): ScanRow => {
  const row: ScanRow = {
    id: `BTCUSDT:5m:${direction}`, direction, symbol: 'BTCUSDT', frame: '5m', price: 100,
    formation: 'horizontal', boundaryType: 'horizontal', status: 'WATCHING', volatilityPct: 0.55,
    levelScore: 98, compressionScore: 98, consolidationScore: 0, breakoutScore: 0, factors: [], rvol: 2,
    structure: { score: 98, direction, start: time / 1000 - 12000, end: time / 1000, low: 98, high: 101,
      duration: 40, atrRatio: 0.6, bbRatio: 0.6, volumeRatio: 0.7, approachATR: 1, reasons: [],
      anchors: (direction === 'LONG' ? [97, 98, 99] : [103, 102, 101]).map((price, i) => ({ price, time: time / 1000 - (3 - i) * 300 })),
      evidence: { pullbacks: [2.8, 1.6, 0.7], rangeRatio: 0.7, approachATR: 0.8, directionShare: 0.8,
        pathEfficiency: 0.75, recentAttacks: 3, rejectionATR: 0.4 } },
    confirmed: true, signalTime: time / 1000, updatedAt: time / 1000, confluence: null, quoteVolume: 100000000,
    change: 0, checkedAt: time, freshUntil: time + 300000, tickSize: 0.1,
    level: { id: direction, price: direction === 'LONG' ? 100.17 : 99.83, low: direction === 'LONG' ? 100.09 : 99.75,
      high: direction === 'LONG' ? 100.25 : 99.91, kind: direction === 'LONG' ? 'high' : 'low',
      originalKind: direction === 'LONG' ? 'high' : 'low', createdAt: time / 1000, anchorTime: time / 1000 - 900,
      lastTouch: time / 1000 - 300, touches: 4, reactions: 4, volumeRatio: 1, score: 98, status: 'WATCHING',
      roleReversed: false, breakTime: null, confirmedAt: null, distancePct: 0.4, distanceATR: 0.8, frame: '5m',
      evidence: { validContacts: 4, freshContacts: 3, widthATR: 0.3, geometryValid: true },
      qualityFactors: [{ name: 'geometry', value: 98, weight: 100, contribution: 98 }] },
  }
  return { ...row, scenario: scenario(row, [], undefined, 0.1, { high: 102, low: 98 }) }
}
const quote = (price: number, offset: number) => ({ symbol: 'BTCUSDT', price, at: time + offset, source: 'trade' as const })

for (const direction of ['LONG', 'SHORT'] as const) test(`live radar progresses, crosses and cannot rearm the same ${direction} episode`, () => {
  const row = candidate(direction)
  const edge = direction === 'LONG' ? row.level.high : row.level.low
  const sign = direction === 'LONG' ? 1 : -1
  const monitor = new PreBreakoutMonitor()
  const q1 = quote(edge - sign * 0.4, 1000)
  const q2 = quote(edge - sign * 0.1, 6000)
  const q3 = quote(edge + sign * 0.02, 11000)
  const q4 = quote(edge - sign * 0.05, 12000)
  const pending = monitor.observe(row, quote(q1.price, 500), undefined, time + 500, settings, radarDefaults)!
  assert.ok(pending.observation.rejected.includes('stability-pending'))
  const first = monitor.observe(row, q1, undefined, q1.at + 3, settings, radarDefaults)!
  assert.equal(first.observation.stage, 'PRE_BREAKOUT')
  assert.equal(first.observation.buffer, 0.1)
  assert.ok(first.observation.distancePct > 0 && first.observation.distanceATR > 0)
  const second = monitor.observe(row, q2, q1, q2.at + 3, settings, radarDefaults)!
  assert.equal(second.observation.stage, 'IMMINENT')
  assert.equal(second.observation.insideZone, true)
  assert.equal(qualifies({ ...row, status: 'IMMINENT', radar: second.observation, livePrice: q2.price }, settings, q2.at + 4), 'READY')
  assert.equal(qualifies({ ...row, status: 'IMMINENT', radar: second.observation, livePrice: q2.price }, settings, q2.at + 11000), null)
  const crossed = monitor.observe(row, q3, q2, q3.at + 3, settings, radarDefaults)!
  assert.equal(crossed.observation.distancePct < 0, true)
  assert.equal(crossed.observation.stage, 'CROSSED')
  assert.equal(crossed.observation.crossingFrom, q2.at)
  assert.equal(crossed.observation.crossedAt, q3.at)
  const restored = new PreBreakoutMonitor()
  restored.restore(crossed.observation, row.freshUntil!)
  for (const item of [monitor, restored]) {
    const returned = item.observe(row, q4, q3, q4.at, settings, radarDefaults)!
    assert.equal(returned.visible, false)
    assert.equal(returned.observation.stage, 'CROSSED')
  }
})

test('gap seed, missing liquidity, old quotes and wick crossings never issue a warning', () => {
  const row = candidate(), monitor = new PreBreakoutMonitor()
  const current = quote(100.15, 1000)
  assert.equal(monitor.observe(row, quote(100.15, -1), undefined, time, settings, radarDefaults), null)
  assert.equal(monitor.observe(row, current, undefined, current.at, settings, radarDefaults, false)?.observation.stage, 'APPROACHING')
  const illiquid = monitor.observe(row, current, undefined, current.at, settings, { ...radarDefaults, minLiquidity: 500000 })!
  assert.ok(illiquid.observation.rejected.includes('liquidity'))
  const wick = { time: time / 1000, open: 100, high: 101, low: 99, close: 100.14, volume: 120 }
  assert.deepEqual(crossedInBars(row, [wick], 60), { from: time, through: time + 60000 })
  const update = monitor.observe(row, { ...current, wick: { time, high: wick.high, low: wick.low } }, undefined, current.at, settings, radarDefaults)!
  assert.equal(update.crossing, true)
  assert.equal(update.outside, false)
  assert.equal(update.visible, false)
})

test('projected boundaries use the observation timestamp and positive distance on the safe side', () => {
  const row = candidate()
  row.level.projection = { at: time / 1000, until: time / 1000 + 30, geometry: 80, perSecond: 0.05 }
  assert.equal(boundaryDistance(row, 100.5, time + 5000).difference, 0)
  assert.equal(boundaryDistance(row, 100.5, time + 10000).difference, 0.25)
  assert.equal(new PreBreakoutMonitor().observe(row, quote(100.5, 31000), undefined, time + 31000, settings, radarDefaults), null)
  assert.notEqual(episodeId(row), episodeId({ ...row, level: { ...row.level, createdAt: row.level.createdAt + 300 } }))
  assert.deepEqual([4, 2, 0.75, 0.35, 0.1].map(monitorCadence), [120000, 20000, 7000, 2000, 0])
  assert.deepEqual(leadInterval(time, time + 60000, time + 120000), { minimum: 1, maximum: 2 })
})

test('hysteresis survives small retreats and an episode records each first transition once', () => {
  const row = candidate()
  const monitor = new PreBreakoutMonitor()
  const imminent = quote(100.07, 1000)
  const retreat = quote(100.035, 5000)
  monitor.observe(row, quote(imminent.price, 500), undefined, time + 500, settings, radarDefaults)
  const first = monitor.observe(row, imminent, undefined, imminent.at, settings, radarDefaults)!
  const second = monitor.observe(row, retreat, imminent, retreat.at, settings, radarDefaults)!
  assert.equal(first.observation.stage, 'IMMINENT')
  assert.equal(second.observation.stage, 'IMMINENT')
  assert.equal(second.first, false)
  assert.equal(second.observation.firstAt, first.observation.firstAt)
  assert.equal(decodeRadar({ ttlMs: 90000 }).ttlMs, 30000)
})

test('score hysteresis only helps an admitted signal and never masks a directional failure', () => {
  const row = candidate(), monitor = new PreBreakoutMonitor()
  const sample = (offset: number, price = 100.11) => quote(price, offset)
  const probe = (offset: number, readiness: number, price?: number, previous?: ReturnType<typeof sample>) =>
    monitor.observe(row, sample(offset, price), previous, time + offset, { ...settings, readiness }, radarDefaults)!.observation
  const first = probe(1000, 0)
  assert.ok(first.rejected.includes('stability-pending'))
  assert.ok(probe(1000, 0).rejected.includes('stability-pending'))
  assert.equal(probe(1500, first.score + 2).stage, 'APPROACHING')
  probe(2000, 0)
  assert.ok(['PRE_BREAKOUT', 'IMMINENT'].includes(probe(2500, 0).stage))
  const held = probe(3000, first.score + 2)
  assert.ok(['PRE_BREAKOUT', 'IMMINENT'].includes(held.stage))
  const retreat = probe(3500, 0, 100.03, sample(3000))
  assert.ok(retreat.rejected.includes('moving-away'))
  assert.equal(retreat.stage, 'APPROACHING')
  for (const direction of ['LONG', 'SHORT'] as const) {
    const wrong = candidate(direction)
    wrong.structure!.anchors!.reverse()
    const price = direction === 'LONG' ? 100.11 : 99.89
    const observed = new PreBreakoutMonitor().observe(wrong, sample(1000, price), undefined, time + 1000, settings, radarDefaults)!
    assert.ok(observed.observation.rejected.includes('direction-swings'))
  }
})

test('an outside first quote records a crossing without manufacturing an earlier warning', () => {
  const row = candidate()
  const monitor = new PreBreakoutMonitor()
  const jump = quote(101.8, 1000)
  const late = monitor.observe(row, jump, undefined, jump.at, settings, radarDefaults)!
  assert.equal(late.crossing, true)
  assert.equal(late.observation.stage, 'LATE')
  assert.equal(late.observation.crossingFrom, undefined)
  assert.equal(late.visible, false)
  const retreat = quote(100.05, 2000)
  assert.equal(monitor.observe(row, retreat, jump, retreat.at, settings, radarDefaults)!.visible, false)
})

test('lead journal records separate display and detection times, and censors unfinished horizons', () => {
  const model = candidate()
  const monitor = new PreBreakoutMonitor()
  const event = quote(100.15, 1000)
  monitor.observe(model, quote(event.price, 500), undefined, time + 500, settings, radarDefaults)
  const alert = monitor.observe(model, event, undefined, event.at, settings, radarDefaults)!.observation
  const row: ScanRow = { ...model, status: 'IMMINENT', radar: alert }
  const out = summarizeRadar([
    { id: 'first', type: 'stage', row, observedAt: event.at },
    { id: 'shown', type: 'display', row, observedAt: event.at + 60000 },
    { id: 'cross', type: 'crossing', row, observedAt: event.at + 130000,
      crossing: { from: event.at + 120000, through: event.at + 130000 } },
  ], event.at + 190000)
  assert.equal(out.algorithm.medianMin, 2)
  assert.equal(out.shown.medianMin, 1)
  assert.equal(out.shown.horizons[1].censored, 1)
  assert.equal(out.algorithm.horizons[1].matched, 1)
})

for (const direction of ['LONG', 'SHORT'] as const) test(`early ${direction} excludes the far half of the zone and a refitted impulse`, () => {
  const row = candidate(direction)
  const sign = direction === 'LONG' ? 1 : -1
  const edge = direction === 'LONG' ? row.level.high : row.level.low
  const moment = quote(edge - sign * 0.03, 1000)
  const monitor = new PreBreakoutMonitor()
  assert.equal(monitor.observe(row, moment, undefined, moment.at, settings, radarDefaults)!.observation.stage, 'APPROACHING')
  const spike = { time: time / 1000 - 300, open: edge - sign, close: edge + sign * 0.6,
    low: edge - 1, high: edge + 1, volume: 200 }
  const crossing = priorImpulse(row, [spike], 300)!
  assert.equal(crossing.through, time)
  monitor.cross(episodeId(row), crossing.through, crossing.from, moment.at + 60000)
  const returnPrice = quote(edge - sign * 0.17, 2000)
  assert.equal(monitor.observe(row, returnPrice, undefined, returnPrice.at, settings, radarDefaults)!.visible, false)
  const retest = { ...row, status: 'RETEST' as const, level: { ...row.level, retestAt: time / 1000 } }
  assert.equal(qualifies(retest, settings, time), 'RETEST')
  assert.equal(monitor.observe(retest, returnPrice, undefined, returnPrice.at, settings, radarDefaults), null)
})

test('expanding and noncontracting reactions fail despite proximity; score responds to different real inputs', () => {
  const row = candidate()
  const mark = quote(100.11, 1000)
  const second = quote(100.14, 1000)
  const observe = (item: ScanRow, event = mark) => {
    const monitor = new PreBreakoutMonitor()
    monitor.observe(item, { ...event, at: event.at - 500 }, undefined, event.at - 500, settings, radarDefaults)
    return monitor.observe(item, event, undefined, event.at, settings, radarDefaults)!.observation
  }
  const ready = observe(row)
  assert.equal(observe({ ...row, confirmed: false }).stage, 'IMMINENT')
  const closer = observe(row, second)
  assert.equal(ready.stage, 'IMMINENT')
  assert.ok(closer.score > ready.score)
  assert.ok(closer.score - ready.score < 1)
  const wide: ScanRow = { ...row, structure: { ...row.structure!, atrRatio: 1.3, bbRatio: 1.2,
    evidence: { pullbacks: [1, 2, 3], rangeRatio: 1.2, approachATR: -0.5 } } }
  const rejected = observe(wide)
  assert.equal(rejected.stage, 'APPROACHING')
  assert.ok(rejected.rejected.includes('pullbacks') && rejected.rejected.includes('expanding-volatility'))
})

test('confirmation varies above the old caps and gives no score to a false or late signal', () => {
  const row = candidate()
  const done = (rvol: number, penetrationATR: number, preserved = 5) => grade({ ...row, status: 'CONFIRMED' as const,
    level: { ...row.level, breakTime: time / 1000, confirmation: { closes: 2, rvol, penetrationATR, preserved, samples: 5 } } }, settings)
  const slight = done(1.6, 0.12)
  const strong = done(2.7, 0.8)
  assert.ok(strong.confirmationScore! > slight.confirmationScore!)
  assert.ok(strong.confirmationScore! > done(2.7, 0.8, 3).confirmationScore!)
  assert.equal(closedRadarStatus({ ...strong, price: 101.7 }, radarDefaults), 'LATE')
  assert.equal(closedRadarStatus({ ...strong, price: 101.7, status: 'RETEST' }, radarDefaults), 'RETEST')
  assert.equal(grade(row, settings).confirmationScore, undefined)
  for (const status of ['FALSE_BREAKOUT', 'LATE'] as const) {
    const invalid = { ...strong, status }
    assert.equal(grade(invalid, settings).confirmationScore, undefined)
    assert.notEqual(qualifies(invalid, settings, time), 'READY')
  }
})

test('strict mode never lets a high score replace a mandatory filter', () => {
  const row = candidate()
  const mark = quote(100.14, 1000)
  const policy = { ...radarDefaults, weights: { level: 100, compression: 0, proximity: 0, approach: 0, contraction: 0, flow: 0, freeSpace: 0 } }
  const observe = (item: ScanRow) => new PreBreakoutMonitor().observe(item, mark, undefined, mark.at,
    { ...settings, compression: 0, readiness: 0 }, policy)!.observation
  const withoutSpace = observe({ ...row, scenario: undefined })
  assert.equal(withoutSpace.score, 98)
  assert.equal(withoutSpace.stage, 'APPROACHING')
  assert.ok(withoutSpace.rejected.includes('unknown-runway'))
  const weak = observe({ ...row, structure: { ...row.structure!, evidence: { ...row.structure!.evidence!, pullbacks: [1, 3, 2.8] } } })
  assert.ok(weak.rejected.includes('pullbacks'))
  assert.equal(weak.stage, 'APPROACHING')
  assert.equal(decodeRadar({ strict: false, limits: { runwayATR: 0 } }).strict, true)
  assert.equal(decodeRadar({ limits: { runwayATR: 0 } }).limits.runwayATR, 0.25)
})

test('a high ranking cannot admit a level with missing or incompatible touch geometry', () => {
  for (const geometryValid of [undefined, false]) {
    const row = candidate(), monitor = new PreBreakoutMonitor()
    row.level.evidence!.geometryValid = geometryValid
    const first = quote(100.15, 500), second = quote(100.15, 1000)
    monitor.observe(row, first, undefined, first.at, settings, radarDefaults)
    const checked = monitor.observe(row, second, first, second.at, settings, radarDefaults)!.observation
    assert.ok(checked.rejected.includes('touch-geometry'))
    assert.equal(checked.stage, 'APPROACHING')
  }
})

test('a valid approach can be watched without promoting it to a strict warning', () => {
  const row = candidate()
  row.structure!.evidence!.pullbacks = [0.8, 0.9]
  const event = quote(100.13, 1000)
  const result = new PreBreakoutMonitor().observe(row, event, undefined, event.at, settings, radarDefaults)!.observation
  assert.equal(result.nearEligible, true)
  assert.ok(result.compressionRejected!.includes('pullbacks'))
  assert.equal(qualifies({ ...row, status: result.stage, livePrice: event.price, radar: result }, settings, event.at), 'NEAR LEVEL')
})

test('proximity does not bypass a weak level, chaos, or a sharp rejection', () => {
  for (const [key, value, reason] of [
    ['pathEfficiency', 0.01, 'market-noise'], ['rejectionATR', 2, 'strong-rejection'], ['recentAttacks', 1, 'few-attacks'],
  ] as const) {
    const row = candidate()
    row.structure!.evidence![key] = value
    const event = quote(100.13, 1000)
    const found = new PreBreakoutMonitor().observe(row, event, undefined, event.at, settings, radarDefaults)!.observation
    assert.ok(found.nearRejected!.includes(reason))
    assert.equal(qualifies({ ...row, status: found.stage, livePrice: event.price, radar: found }, settings, event.at), null)
  }
  const row = candidate()
  row.level.evidence!.validContacts = 2
  const event = quote(100.13, 1000)
  const found = new PreBreakoutMonitor().observe(row, event, undefined, event.at, settings, radarDefaults)!.observation
  assert.ok(found.nearRejected!.includes('contact-history'))
})

test('consolidation cannot substitute for a contracting range setup; verified runway is scored', () => {
  const row = { ...candidate(), boundaryType: 'range' as const, consolidationScore: 100 }
  row.structure!.evidence!.pullbacks = [0.5, 1]
  const event = quote(100.13, 1000)
  const found = new PreBreakoutMonitor().observe(row, event, undefined, event.at, settings, radarDefaults)!.observation
  assert.equal(found.factors.find((factor) => factor.name === 'compression')?.value, 0)
  assert.ok(found.factors.find((factor) => factor.name === 'freeSpace')!.value! > 0)
})
