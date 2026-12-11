import { median } from '../analysis/math.ts'
import type { BookView } from './orderBookSync.ts'

export type AggTrade = { id: number; at: number; price: number; quantity: number; side: 'buy' | 'sell'; visibleQuantity?: number }
export type Density = {
  side: 'bid' | 'ask'; price: number; quantity: number; notional: number; relativeDepth: number
  firstSeen: number; initialQuantity: number; distancePct: number; change: number; matched: number | null; replenished: number | null; qualified: boolean
}
export type DensityChange = { at: number; side: Density['side']; price: number; to?: number; notional: number; initialQuantity: number; ageMs: number;
  kind: 'replenished' | 'reduced' | 'removed' | 'possible-move' | 'short-lived'; evidence?: 'traded-at-price' | 'possible-cancel' | 'unknown' }
export function adaptiveDepthFloor(notionals: readonly number[], minimum = 0) {
  const ordered = notionals.filter((value) => Number.isFinite(value) && value > 0).sort((a, b) => a - b)
  const typical = median(ordered)
  const upper = ordered[Math.floor((ordered.length - 1) * 0.8)] ?? 0
  return ordered.length >= 3 ? Math.max(minimum, typical * 3, upper * 1.4) : minimum || Infinity
}
export function parseAggTrade(data: unknown): AggTrade | null {
  if (!data || typeof data !== 'object') return null
  const event = data as Record<string, unknown>
  const id = Number(event.a), at = Number(event.T), price = Number(event.p), quantity = Number(event.q)
  if (event.e !== 'aggTrade' || typeof event.m !== 'boolean' || !Number.isSafeInteger(id)
    || ![at, price, quantity].every((n) => Number.isFinite(n) && n > 0)) return null
  const normal = Number(event.nq)
  return { id, at, price, quantity, side: event.m ? 'sell' : 'buy',
    visibleQuantity: event.nq != null && normal >= 0 && normal <= quantity ? normal : undefined }
}

export class DensityTracker {
  private prior = new Map<string, Density>()
  private trades: AggTrade[] = []
  private lastId = -1
  private start = 0
  private previousAt = 0
  private volumes: number[] = []
  private delta = 0
  private lastMid = 0
  private completeFrom: number | null = null

  resetBook() {
    this.prior.clear()
    this.previousAt = 0
    this.lastMid = 0
    this.volumes = []
  }

  connect(at: number) {
    this.start = at
    this.completeFrom = at
    this.trades = []
    this.lastId = -1
    this.delta = 0
  }

  disconnect() {
    this.completeFrom = null
    this.resetBook()
  }

  add(trade: AggTrade) {
    if (this.completeFrom === null || trade.id <= this.lastId) return false
    if (this.lastId >= 0 && trade.id !== this.lastId + 1) {
      this.connect(trade.at)
      this.resetBook()
    }
    this.lastId = trade.id
    this.delta += (trade.side === 'buy' ? 1 : -1) * trade.quantity
    this.trades.push(trade)
    if (this.trades.length > 20000) {
      this.trades = this.trades.slice(-10000)
      this.completeFrom = this.trades[0].at
    }
    return true
  }

  observe(book: BookView, at: number, minimum = 0, tapeAvailable = true) {
    const continuity = this.previousAt > 0 && at - this.previousAt <= 3000
    if (!continuity) this.resetBook()
    const observed = this.trades.filter((trade) => trade.at > this.previousAt && trade.at <= at)
    this.trades = this.trades.filter((trade) => trade.at > at)
    const tapeReady = tapeAvailable && this.lastId >= 0 && this.completeFrom !== null && this.completeFrom <= this.previousAt && continuity
    const matched = new Map<string, number>()
    let buys = 0, sells = 0
    for (const trade of observed) {
      const key = `${trade.side === 'buy' ? 'ask' : 'bid'}:${trade.price}`
      matched.set(key, (matched.get(key) ?? 0) + (trade.visibleQuantity ?? trade.quantity))
      if (trade.side === 'buy') buys += trade.price * trade.quantity
      else sells += trade.price * trade.quantity
    }
    const current = new Map<string, Density>()
    const removed: (Density & { evidence: 'traded-at-price' | 'possible-cancel' | 'unknown' })[] = []
    const thresholds = { bid: Infinity, ask: Infinity }
    for (const [side, levels] of [['bid', book.bids], ['ask', book.asks]] as const) {
      const visible = levels.slice(0, 60)
      const notionals = visible.map(([price, quantity]) => price * quantity)
      const typical = median(notionals)
      const floor = adaptiveDepthFloor(notionals, minimum)
      thresholds[side] = floor
      for (const [price, quantity] of visible) {
        const key = `${side}:${price}`, old = this.prior.get(key)
        const trades = tapeReady ? matched.get(key) ?? 0 : null
        const change = old ? quantity - old.quantity : 0
        const alreadyDense = old?.qualified
        current.set(key, {
          side, price, quantity, notional: price * quantity,
          relativeDepth: typical > 0 ? price * quantity / typical : 0,
          firstSeen: alreadyDense ? old.firstSeen : at, initialQuantity: alreadyDense ? old.initialQuantity : quantity, distancePct: (price / book.mid - 1) * 100,
          change, matched: trades, replenished: trades !== null && old ? Math.max(0, change + trades) : null,
          qualified: price * quantity >= floor,
        })
      }
      const boundary = visible.at(-1)?.[0]
      if (boundary === undefined) continue
      for (const [key, old] of this.prior) {
        if (old.side !== side || current.has(key) || !old.qualified) continue
        if (side === 'bid' ? old.price < boundary : old.price > boundary) continue
        const trades = tapeReady ? matched.get(key) ?? 0 : null
        removed.push({ ...old, change: -old.quantity, matched: trades,
          evidence: trades === null ? 'unknown' : trades > 0 ? 'traded-at-price' : 'possible-cancel' })
      }
    }
    const total = buys + sells
    const typicalVolume = median(this.volumes)
    const rvol = tapeReady && this.volumes.length >= 20 && typicalVolume > 0 ? total / typicalVolume : null
    const imbalance = total > 0 ? (buys - sells) / total : null
    const progressPct = this.lastMid > 0 ? (book.mid / this.lastMid - 1) * 100 : null
    const densities = [...current.values()].filter((level) => level.qualified)
      .sort((a, b) => b.notional - a.notional).slice(0, 20)
    const changes: DensityChange[] = []
    const describe = (level: Density, kind: DensityChange['kind']): DensityChange =>
      ({ at, side: level.side, price: level.price, notional: level.notional, initialQuantity: level.initialQuantity, ageMs: at - level.firstSeen, kind })
    for (const level of densities) {
      if (level.change > 0 || (level.replenished ?? 0) > 0) changes.push(describe(level, 'replenished'))
      else if (level.change < 0) changes.push({ ...describe(level, 'reduced'),
        evidence: level.matched === null ? 'unknown' : level.matched > 0 ? 'traded-at-price' : 'possible-cancel' })
    }
    const moved = new Set<string>()
    for (const old of removed) {
      const replacement = old.evidence === 'possible-cancel' ? densities.find((level) => level.side === old.side
        && level.firstSeen === at && !moved.has(`${level.side}:${level.price}`) && Math.abs(level.price / old.price - 1) <= 0.002
        && Math.abs(level.notional / old.notional - 1) <= 0.2) : undefined
      if (replacement) moved.add(`${replacement.side}:${replacement.price}`)
      changes.push({ ...describe(old, replacement ? 'possible-move'
        : old.evidence === 'possible-cancel' && at - old.firstSeen <= 3000 ? 'short-lived' : 'removed'),
        evidence: old.evidence, to: replacement?.price })
    }
    const holdingSide: Density['side'] = (imbalance ?? 0) > 0 ? 'ask' : 'bid'
    const absorbing = densities.filter((level) => level.side === holdingSide && Math.abs(level.distancePct) <= 0.1
      && (level.matched ?? 0) > 0 && (level.replenished ?? 0) > 0 && at - level.firstSeen >= 3000)
    const replenished = absorbing.reduce((sum, level) => sum + (level.replenished ?? 0) * level.price, 0)
    const absorption = rvol !== null && rvol >= 2 && imbalance !== null && Math.abs(imbalance) >= 0.5
      && progressPct !== null && Math.abs(progressPct) <= 0.03 && replenished > 0
      ? { holdingSide, aggressor: imbalance > 0 ? 'buy' : 'sell', possibleMove: imbalance > 0 ? 'SHORT' : 'LONG',
        replenished, prices: absorbing.map((level) => level.price) } as const
      : null
    if (tapeReady) this.volumes = [...this.volumes, total].slice(-60)
    this.previousAt = at
    this.lastMid = book.mid
    this.prior = current
    return { at, densities, removed, changes, tapeReady, rvol, imbalance, progressPct, absorption, buys, sells,
      delta: tapeReady ? this.delta : null, thresholds, windowSeconds: (at - this.start) / 1000 }
  }
}
