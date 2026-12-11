import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { orderEvidence } from '../src/analysis/orderEvidence.ts'
import type { Setup } from '../src/analysis/types.ts'
import { groupDepth, tradeRows } from '../src/market/orderFlowView.ts'
import { DensityTracker, parseAggTrade } from '../src/market/orderFlow.ts'
import { OrderBookSync } from '../src/market/orderBookSync.ts'

test('price buckets preserve traded notional and opposite sides independently', () => {
  const levels = [[100.1, 2], [100.2, 3]] as const
  assert.deepEqual(groupDepth(levels, 'bid', 1), [{ price: 100, notional: 100.1 * 2 + 100.2 * 3 }])
  assert.deepEqual(groupDepth(levels, 'ask', 1), [{ price: 101, notional: 100.1 * 2 + 100.2 * 3 }])
  const records = [
    parseAggTrade({ e: 'aggTrade', a: 1, T: 1000, p: '100', q: '1', nq: '0.5', m: false })!,
    parseAggTrade({ e: 'aggTrade', a: 2, T: 1100, p: '110', q: '2', m: false })!,
    parseAggTrade({ e: 'aggTrade', a: 3, T: 1200, p: '100', q: '1', m: true })!,
  ]
  assert.equal(records[0].visibleQuantity, 0.5)
  assert.deepEqual(tradeRows(records, 150, 1000).map(({ side, notional, count }) => ({ side, notional, count })),
    [{ side: 'buy', notional: 320, count: 2 }])
})

test('density tracker exposes initial volume, possible moves and unobservable execution after a gap', () => {
  const tracker = new DensityTracker(), book = new OrderBookSync()
  const base = 1700000000000
  tracker.connect(base)
  tracker.add({ id: 1, at: base + 1, side: 'buy', price: 102, quantity: 1 })
  book.snapshot({ lastUpdateId: 10, bids: [['99', '1'], ['98', '1'], ['97', '1']],
    asks: [['101', '1'], ['101.1', '2000'], ['101.2', '1'], ['102', '1'], ['103', '1']] })
  book.delta({ U: 10, u: 11, pu: 9, E: base + 1, b: [], a: [] })
  assert.equal(tracker.observe(book.view(3), base + 1000).densities[0].initialQuantity, 2000)
  book.delta({ U: 12, u: 12, pu: 11, E: base + 2, b: [], a: [['101.1', '0'], ['101.15', '1990']] })
  const result = tracker.observe(book.view(3), base + 2000)
  assert.ok(result.changes.some((item) => item.kind === 'possible-move' && item.to === 101.15))
  tracker.disconnect()
  book.delta({ U: 13, u: 13, pu: 12, E: base + 3, b: [], a: [['101.15', '0']] })
  assert.equal(tracker.observe(book.view(3), base + 3000).tapeReady, false)
})

test('imbalance alone is neutral, synchronized execution can support an approach, absorption offsets it', () => {
  function row(holding?: 'bid' | 'ask', withWall = false): Setup {
    return { direction: 'LONG', marketFacts: { book: {
      mid: 100, visibleRangePct: 2,
      flow: { imbalance: 0.85, tradedUSDT: 20000, absorption: holding ?? null, absorptionPrices: holding ? [100] : [] },
      densities: withWall ? [{ side: 'ask', price: 100, ageMs: 6500, notional: 15000, change: -10000, matched: 8000, replenished: 0 }] : [],
    } } } as Setup
  }
  assert.equal(orderEvidence(row(), 100, 1, 0.4)?.adjustment, 0)
  assert.equal(orderEvidence(row(undefined, true), 100, 1, 0.4)?.supports, true)
  assert.equal(orderEvidence(row(undefined, true), 100, 1, -0.1)?.supports, false)
  assert.equal(orderEvidence(row('ask', true), 100, 1, 0.4)?.adjustment, -8)
  assert.equal(orderEvidence({ direction: 'LONG' } as Setup, 100, 1, 1), undefined)
})
