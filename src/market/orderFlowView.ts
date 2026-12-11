import type { AggTrade } from './orderFlow.ts'

export function groupDepth(levels: readonly (readonly [number, number])[], side: 'bid' | 'ask', step: number) {
  const buckets = new Map<number, number>()
  for (const [price, quantity] of levels) {
    const ticks = price / step
    const key = step > 0 && Number.isSafeInteger(Math.trunc(ticks))
      ? (side === 'bid' ? Math.floor(ticks + 1e-8) : Math.ceil(ticks - 1e-8)) * step : price
    buckets.set(key, (buckets.get(key) ?? 0) + price * quantity)
  }
  return [...buckets].map(([price, notional]) => ({ price, notional })).sort((a, b) => side === 'bid' ? b.price - a.price : a.price - b.price)
}

export function tradeRows(trades: readonly AggTrade[], minimum: number, interval: number) {
  const groups = new Map<string, { id: string; at: number; side: AggTrade['side']; notional: number; quantity: number; count: number }>()
  for (const trade of trades) {
    const id = interval ? `${Math.floor(trade.at / interval)}:${trade.side}` : String(trade.id)
    const group = groups.get(id) ?? { id, at: trade.at, side: trade.side, notional: 0, quantity: 0, count: 0 }
    group.at = Math.max(group.at, trade.at)
    group.notional += trade.price * trade.quantity
    group.quantity += trade.quantity
    group.count++
    groups.set(id, group)
  }
  return [...groups.values()].filter((row) => row.notional >= minimum)
    .sort((a, b) => b.at - a.at).map((row) => ({ ...row, price: row.notional / row.quantity }))
}
