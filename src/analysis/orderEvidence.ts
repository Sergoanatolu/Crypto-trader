import type { Setup } from './types.ts'

export function orderEvidence(row: Setup, edge: number, atr: number, approach: number | null, obstacleATR = 1.5) {
  const book = row.marketFacts?.book
  const flow = book?.flow
  if (!book || !(atr > 0)) return undefined
  const sign = row.direction === 'LONG' ? 1 : -1
  const opposing = sign > 0 ? 'ask' : 'bid'
  const horizon = atr * Math.max(1.5, obstacleATR)
  const walls = (book.densities ?? []).filter((level) => level.side === opposing && level.ageMs >= 3000)
  const atLevel = walls.filter((level) => Math.abs(level.price - edge) <= atr * 0.35)
  const ahead = walls.filter((level) => sign * (level.price - edge) > atr * 0.35
    && sign * (level.price - edge) <= horizon).sort((a, b) => Math.abs(a.price - edge) - Math.abs(b.price - edge))[0]
  const absorbed = flow?.absorption === opposing && (flow.absorptionPrices ?? []).some((price) => Math.abs(price - edge) <= atr * 0.35)
  const executed = atLevel.some((level) => (level.matched ?? 0) > 0 && level.change < 0
    && (level.matched ?? 0) >= Math.min(-level.change * 0.5, level.notional * 0.15)
    && (level.replenished ?? 0) < (level.matched ?? 0) * 0.5)
  const replenishing = Boolean(flow && atLevel.some((level) => (level.matched ?? 0) > 0
    && (level.replenished ?? 0) >= (level.matched ?? 0) * 0.5))
  const aggression = flow?.imbalance == null ? null : flow.imbalance * sign
  const covered = book.mid !== undefined && book.visibleRangePct !== undefined
    && Math.max(Math.abs(edge - book.mid), Math.abs(edge + sign * horizon - book.mid)) <= book.mid * book.visibleRangePct / 100
  const supports = covered && Boolean(flow) && executed && (aggression ?? 0) >= 0.3 && (approach ?? 0) > 0 && !absorbed && !ahead && !replenishing
  const adjustment = absorbed ? -8 : replenishing || ahead ? -4 : atLevel.length && (!flow || !executed) ? -3 : supports ? 3 : 0
  return { adjustment, aggression, tradedUSDT: flow?.tradedUSDT ?? null, absorbed, executed, supports, replenishing,
    wallUSDT: atLevel.reduce((sum, wall) => sum + wall.notional, 0), nextObstacle: ahead?.price }
}
