import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { mergeBars, topSetups } from '../src/analysis/runtime.ts'
import { analyzeMarket } from '../src/analysis/engine.ts'
import { readFileSync } from 'node:fs'
import type { ScanRow } from '../src/analysis/types.ts'
const fixture = JSON.parse(readFileSync(new URL('./fixtures/btcusdt-5m.json', import.meta.url), 'utf8'))
test('incremental OHLCV detects gaps, repairs overlaps and retains a bounded history', () => {
  const bars = fixture.bars
  const broken = mergeBars(bars.slice(0, 50), [bars[52]], '5m')
  assert.equal(broken.gap, true)
  const repaired = mergeBars(broken.bars, bars.slice(49, 54), '5m', 53)
  assert.equal(repaired.gap, false); assert.equal(repaired.bars.length, 53)
  assert.equal(new Set(repaired.bars.map((b) => b.time)).size, 53)
})
test('overlapping setups group by direction and timeframe, retaining independent frames', () => {
  const report = analyzeMarket({ symbol: 'BTCUSDT', frame: '5m', bars: fixture.bars, now: Date.parse(fixture.fetchedAt) })
  const row = { ...report.setups[0], quoteVolume: 1e8, change: 0, checkedAt: 0 } as ScanRow
  const other = { ...row, id: 'other', level: { ...row.level, id: 'other' }, breakoutScore: row.breakoutScore - 1 }
  assert.equal(topSetups([row, row, other]).length, 1)
  assert.equal(topSetups([row, other], false).length, 2)
  assert.equal(topSetups([row, { ...other, frame: '15m' }]).length, 2)
})
