import assert from 'node:assert/strict'
import test from 'node:test'
import type { Bar } from '../src/levels.ts'
import { frameSeconds } from '../src/analysis/config.ts'
import { aggregateClosed, closeAt, structureFrames, structureFromMinutes, structurePadding } from '../src/analysis/weeklyStructure.ts'
import { missingMinutes, missingPages } from '../src/analysis/weeklyHistory.ts'
import { trackBoundary } from '../src/analysis/boundaries.ts'
import { analysisConfig } from '../src/analysis/config.ts'
import type { Zone } from '../src/analysis/types.ts'

const start = 2_000_016_000
const candle = (time: number, close = 100): Bar =>
  ({ time, open: close, high: close + 1, low: close - 1, close, volume: 4, quoteVolume: 400, takerBuyVolume: 1 })

test('seven days are fully aligned on all five frames and exclude the open minute', () => {
  const end = start + 168 * 3600 + 660
  const minutes = Array.from({ length: (end - start + structurePadding) / 60 + 1 }, (_, i) => candle(start - structurePadding + i * 60))
  minutes.at(-1)!.high = 1000
  for (const frame of structureFrames) {
    const step = frameSeconds(frame)
    const bars = aggregateClosed(minutes, frame, end)
    assert.equal(bars.length, 168 * 3600 / step)
    assert.equal(bars[0].time, closeAt(end, step) - 168 * 3600)
    assert.equal(bars.at(-1)!.time + step, closeAt(end, step))
    assert.equal(bars.at(-1)!.volume, 4 * step / 60)
    assert.equal(bars.at(-1)!.quoteVolume, 400 * step / 60)
    assert.equal(bars.at(-1)!.takerBuyVolume, step / 60)
    assert.equal(bars.at(-1)!.high, 101)
  }
  assert.equal(structureFromMinutes(minutes, end)?.high, 101)
  assert.equal(structureFromMinutes(minutes, end)?.low, 99)
  assert.deepEqual(structureFromMinutes(minutes, end), structureFromMinutes(minutes.slice(0, -1), end))
})

test('a missing minute invalidates its higher bucket and requests only the missing interval', () => {
  const at = closeAt(start, 300)
  const bars = [0, 60, 60, 180, 240, 300, 360, 420, 480, 540].map((offset) => candle(at + offset))
  assert.deepEqual(aggregateClosed(bars, '5m', at + 600, 1).map(({ time }) => time), [at + 300])
  assert.deepEqual(missingMinutes(bars, at, at + 600), { from: at + 120, end: at + 180 })
  bars.splice(3, 0, candle(at + 120))
  assert.equal(missingMinutes(bars, at, at + 600), undefined)
  assert.equal(aggregateClosed(bars, '5m', at + 600, 1)[0].volume, 20)
})

test('backfill batches skip cached candles, avoid overlapping pages and respect the REST page size', () => {
  const pages = missingPages([candle(start + 60), candle(start + 600)], start, start + 2000 * 60)
  assert.deepEqual(pages, [
    { from: start, end: start + 60 },
    { from: start + 120, end: start + 600 },
    { from: start + 660, end: start + 660 + 499 * 60 },
  ])
})

test('weekly level retains the origin timeframe and times a lower-timeframe crossing at its actual close', () => {
  const zone = { id: '1H:level', frame: '1H', price: 100, low: 99, high: 101, createdAt: start - 3600,
    originalKind: 'high', kind: 'high', breakTime: null, confirmedAt: null, status: 'WATCHING' } as Zone
  const bars = [candle(start, 99), candle(start + 300, 103), candle(start + 600, 104)]
  const tracked = trackBoundary(zone, bars, [2, 2, 2], analysisConfig, 0, '5m')
  assert.equal(tracked.frame, '1H')
  assert.equal(tracked.breakTime, start + 600)
  assert.equal(tracked.breakMark?.price, 103)
  assert.equal(zone.breakTime, null)
})
