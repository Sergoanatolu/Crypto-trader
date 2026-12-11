import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { completedPullbacks } from '../src/analysis/formations.ts'
import { summarizeDecisions } from '../src/analysis/radarDiagnostics.ts'
import { beforeBoundaryCenter, breakoutEventAt, qualifies, hunterDefaults, recentEventMs } from '../src/analysis/hunter.ts'
import { structuralLevelQuality } from '../src/analysis/levelQuality.ts'
import type { ScanRow, Zone } from '../src/analysis/types.ts'

const time = 1700001000000
const zone: Zone = { id: 'x', frame: '5m', price: 100, low: 99.9, high: 100.1, originalKind: 'high', kind: 'high',
  createdAt: 0, anchorTime: 0, lastTouch: 6, touchTimes: [0, 3, 6], touches: 3, reactions: 2, volumeRatio: 1,
  score: 69, roleReversed: false, status: 'WATCHING', breakTime: null, confirmedAt: null, distancePct: 0, distanceATR: 0 }

test('finished reactions use the extremes between independent contacts symmetrically', () => {
  const prices = [96, 98, 97, 92, 99, 98.5, 90, 85, 88]
  const bars = prices.map((low, i) => ({ time: i, open: 100, close: 100, high: 100.15, low, volume: 5 }))
  const mirror = bars.map((bar) => ({ ...bar, low: 200 - bar.high, high: 200 - bar.low }))
  const long = completedPullbacks(zone, bars, 1).map((x) => Math.round(x * 10))
  assert.deepEqual(long, [31, 16])
  assert.deepEqual(completedPullbacks({ ...zone, originalKind: 'low', kind: 'low' }, mirror, 1).map((x) => Math.round(x * 10)), long)
  assert.equal(completedPullbacks(zone, bars.slice(0, 6), 1).length, 1)
})

test('structural quality excludes optional book and higher timeframe effects without dropping missing core weights', () => {
  const scored = { ...zone, qualityFactors: [
    { name: 'touches', value: 80, weight: 30, contribution: 24 },
    { name: 'reaction', value: 90, weight: 30, contribution: 27 },
    { name: 'geometry', value: null, weight: 15, contribution: 0 },
    { name: 'higherFrame', value: 0, weight: 15, contribution: 0 },
    { name: 'stability', value: null, weight: 10, contribution: 0 },
  ] }
  assert.deepEqual(structuralLevelQuality(scored), { score: 68, coverage: 80 })
  scored.qualityFactors[3] = { name: 'higherFrame', value: 100, weight: 15, contribution: 15 }
  assert.deepEqual(structuralLevelQuality(scored), { score: 68, coverage: 80 })
})

test('a fresh check or later confirmation does not extend breakout age; retest has its own event', () => {
  const row = { level: { ...zone, breakTime: time / 1000, confirmedAt: (time + 120000) / 1000 },
    frame: '5m', status: 'CONFIRMED', direction: 'LONG', levelScore: 75, checkedAt: time + recentEventMs + 20000,
    freshUntil: time + recentEventMs + 30000, price: 101 } as ScanRow
  assert.equal(qualifies(row, hunterDefaults, time + recentEventMs), 'BREAKOUT')
  assert.equal(qualifies(row, hunterDefaults, time + recentEventMs + 1), null)
  assert.equal(breakoutEventAt({ ...row, firstCrossAt: time - 4000 }), time - 4000)
  const retest = { ...row, status: 'RETEST' as const, level: { ...row.level, retestAt: (time + recentEventMs) / 1000 } }
  assert.equal(qualifies(retest, hunterDefaults, time + recentEventMs + 1), 'RETEST')
  assert.equal(beforeBoundaryCenter(row, 100, 10), false)
  assert.equal(beforeBoundaryCenter({ ...row, direction: 'SHORT' }, 100, 10), false)
})

test('diagnostics count overlapping causes and replace decisions that expire', () => {
  const audit = summarizeDecisions([
    { id: 'a', at: 100, inWindow: true, reasons: ['touches', 'readiness'] },
    { id: 'b', at: 100, inWindow: true, reasons: ['touches'] },
    { id: 'c', at: 100, inWindow: true, reasons: [], quoteUntil: 110 },
    { id: 'd', at: 100, inWindow: false, reasons: ['out-of-range'] },
  ], 111)
  assert.deepEqual([audit.total, audit.near, audit.passed, audit.rejected], [4, 3, 0, 4])
  assert.deepEqual(audit.reasons.find((item) => item.reason === 'touches'), { reason: 'touches', all: 2, near: 2, only: 1 })
  assert.equal(audit.reasons.find((item) => item.reason === 'stale-quote')?.only, 1)
})
