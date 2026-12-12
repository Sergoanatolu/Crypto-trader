import type { Bar } from '../levels.ts'
import type { Setup, Zone } from './types.ts'
import { edgeAt } from './hunter.ts'
export const contextConfig = { feeBps: 5, slippageBps: 3, stopBufferATR: 0.25, entryBufferATR: 0.25, atrTargets: [1, 2, 3], correlationWindow: 60 }
export function scenario(setup: Setup, levels: Zone[], cfg = contextConfig, entryBufferATR = cfg.entryBufferATR, seen?: { high: number; low: number }) {
  const atr = setup.price * setup.volatilityPct / 100, sign = setup.direction === 'LONG' ? 1 : -1
  const edge = edgeAt(setup.level, setup.direction, setup.updatedAt)
  const entry = edge + sign * entryBufferATR * atr
  const invalidation = edge - sign * (setup.level.high - setup.level.low + cfg.stopBufferATR * atr)
  const otherBoundary = setup.direction === 'LONG' ? 'SHORT' : 'LONG'
  const obstacle = levels.reduce<{ price: number; frame: string } | null>((nearest, zone) => {
    if (zone.id === setup.level.id || ['INVALIDATED', 'FALSE_BREAKOUT'].includes(zone.status) || zone.geometricCross
      || setup.weeklyContext && zone.breakTime !== null && !zone.roleReversed
      || zone.touches < 2 || zone.score < 35 || zone.kind !== (sign > 0 ? 'high' : 'low')
      || setup.updatedAt > (zone.projection?.until ?? Infinity)) return nearest
    if (!zone.projection && !setup.level.projection && zone.originalKind === setup.level.originalKind
      && Math.abs(zone.price - setup.level.price) <= Math.min(zone.high - zone.low, setup.level.high - setup.level.low) / 2) return nearest
    // Extrapolating the same tests beyond a horizontal shelf is not
    // evidence of a second obstacle. Require a traded extreme beyond it.
    if (setup.weeklyContext && !setup.level.projection && zone.projection
      && !zone.touchHistory?.valid.some((touch) => sign * (touch.price - edge) > 0)) return nearest
    const price = edgeAt(zone, otherBoundary, setup.updatedAt)
    if (sign * (price - edge) <= 0 || nearest && sign * (price - nearest.price) >= 0) return nearest
    return { price, frame: zone.frame }
  }, null)
  const target = obstacle?.price ?? null
  const cost = entry * 2 * (cfg.feeBps + cfg.slippageBps) / 10000
  const risk = sign * (entry - invalidation) + cost, reward = target === null ? null : sign * (target - entry) - cost
  return { entry, invalidation, target, obstacle, observedBeyond: sign > 0 ? seen?.high : seen?.low,
    freeSpacePct: target === null ? null : Math.abs(target - edge) / edge * 100, freeSpaceATR: target === null || !atr ? null : Math.abs(target - edge) / atr, riskReward: reward === null || risk <= 0 || reward <= 0 ? null : reward / risk, atrTargets: cfg.atrTargets.map((multiple) => ({ multiple, price: entry + sign * atr * multiple })), potentialMove: target !== null ? { low: Math.min(entry, target), high: Math.max(entry, target), conditional: true } : null, costsBpsRoundTrip: 2 * (cfg.feeBps + cfg.slippageBps) }
}
export function alignedContext(bars: Bar[], benchmark: Bar[], count = contextConfig.correlationWindow) {
  const other = new Map(benchmark.map((b) => [b.time, b.close]))
  const matched = bars.filter((b) => other.has(b.time)).slice(-(count + 1))
  if (matched.length < count + 1) return { correlation: null, relativeStrengthPct: null, samples: matched.length - 1 }
  const step = bars[1]?.time - bars[0]?.time
  if (matched.some((b, i) => i > 0 && b.time - matched[i - 1].time !== step)) return { correlation: null, relativeStrengthPct: null, samples: matched.length - 1 }
  const a: number[] = [], b: number[] = []
  for (let i = 1; i < matched.length; i++) { a.push(Math.log(matched[i].close / matched[i - 1].close)); b.push(Math.log(other.get(matched[i].time)! / other.get(matched[i - 1].time)!)) }
  const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length, ma = mean(a), mb = mean(b)
  const covariance = a.reduce((s, v, i) => s + (v - ma) * (b[i] - mb), 0), denominator = Math.sqrt(a.reduce((s, v) => s + (v - ma) ** 2, 0) * b.reduce((s, v) => s + (v - mb) ** 2, 0))
  return { correlation: denominator ? covariance / denominator : null, relativeStrengthPct: (matched.at(-1)!.close / matched[0].close - other.get(matched.at(-1)!.time)! / other.get(matched[0].time)!) * 100, samples: a.length }
}
export function cvdSeries(bars: Bar[]) {
  let cumulative = 0, complete = true
  return bars.map((b) => { const delta = b.takerBuyVolume === undefined || !Number.isFinite(b.takerBuyVolume) || b.takerBuyVolume < 0 || b.takerBuyVolume > b.volume ? null : b.takerBuyVolume * 2 - b.volume; if (delta === null) complete = false; else cumulative += delta; return { time: b.time, delta, cvd: complete ? cumulative : null } })
}
export function detectSweep(bars: Bar[], lookback = 20) {
  if (bars.length < lookback + 21) return null
  const last = bars.at(-1)!, prior = bars.slice(-lookback - 1, -1), high = Math.max(...prior.map((b) => b.high)), low = Math.min(...prior.map((b) => b.low))
  const volume = bars.slice(-21, -1).reduce((s, b) => s + b.volume, 0) / 20
  if (volume <= 0 || last.volume / volume < 1.2) return null
  if (last.high > high && last.close < high) return { side: 'SHORT', level: high, time: last.time, rvol: last.volume / volume, heuristic: true }
  if (last.low < low && last.close > low) return { side: 'LONG', level: low, time: last.time, rvol: last.volume / volume, heuristic: true }
  return null
}
