import type { Setup } from './types.ts'

export function orderEvidence(row: Setup, edge: number, atr: number, approach: number | null) {
  const book = row.marketFacts?.book
  const flow = book?.flow
  if (!book || !flow || !(atr > 0)) return undefined
  const sign = row.direction === 'LONG' ? 1 : -1
  const opposing = sign > 0 ? 'ask' : 'bid'
  const walls = (book.densities ?? []).filter((level) => level.side === opposing && level.ageMs >= 3000)
  const atLevel = walls.filter((level) => Math.abs(level.price - edge) <= atr * 0.35)
  const ahead = walls.filter((level) => sign * (level.price - edge) > atr * 0.35
    && sign * (level.price - edge) <= atr * 1.5).sort((a, b) => Math.abs(a.price - edge) - Math.abs(b.price - edge))[0]
  const absorbed = flow.absorption === opposing
  const executed = atLevel.some((level) => (level.matched ?? 0) > 0 && level.change < 0
    && (level.matched ?? 0) >= Math.min(-level.change * 0.5, level.notional * 0.15)
    && (level.replenished ?? 0) < (level.matched ?? 0) * 0.5)
  const aggression = (flow.imbalance ?? 0) * sign
  const covered = book.mid !== undefined && book.visibleRangePct !== undefined
    && Math.max(Math.abs(edge - book.mid), Math.abs(edge + sign * atr * 1.5 - book.mid)) <= book.mid * book.visibleRangePct / 100
  const supports = covered && executed && aggression >= 0.3 && (approach ?? 0) > 0 && !absorbed && !ahead
  const adjustment = absorbed ? -8 : ahead ? -4 : atLevel.length && !executed ? -3 : supports ? 3 : 0
  return { adjustment, aggression, tradedUSDT: flow.tradedUSDT, absorbed, executed, supports,
    wallUSDT: atLevel.reduce((sum, wall) => sum + wall.notional, 0), nextObstacle: ahead?.price }
}
