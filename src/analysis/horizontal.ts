import type { Bar } from '../levels.ts'
import type { Pivot, Zone } from './types.ts'
import { analysisConfig as defaults, type AnalysisConfig } from './config.ts'
import { clamp, mean } from './math.ts'

// Process confirmations and candles in timestamp order. A pivot becomes available
// only at i + radius; its wick time is an anchor, never a historical signal time.
export function horizontalLevels(bars: Bar[], atr: number[], pivots: Pivot[], frame: string, cfg: AnalysisConfig = defaults): Zone[] {
  type Internal = Zone & { lastIndex: number; departed: boolean; beyond: number; breakIndex: number; confirmedIndex: number; touchVolumes: number[] }
  const zones: Internal[] = []
  let cursor = 0
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i], a = atr[i]
    if (a <= 0) continue
    while (cursor < pivots.length && pivots[cursor].confirmedAt === i) {
      const pivot = pivots[cursor++]
      const tolerance = pivot.atr * cfg.zoneATR
      // A bounded zone prevents chaining a long staircase into one price level.
      const existing = zones.find((z) => z.originalKind === pivot.kind && z.status !== 'INVALIDATED' && pivot.price >= z.low && pivot.price <= z.high)
      if (!existing) zones.push({
        id: `${frame}:${pivot.kind}:${pivot.time}`, price: pivot.price, low: pivot.price - tolerance, high: pivot.price + tolerance,
        kind: pivot.kind, originalKind: pivot.kind, createdAt: bar.time, anchorTime: pivot.time,
        lastTouch: pivot.time, touches: 1, reactions: 1, volumeRatio: 0, score: 0, status: 'FORMING', roleReversed: false,
        breakTime: null, confirmedAt: null, distancePct: 0, distanceATR: 0, frame,
        lastIndex: pivot.index, departed: true, beyond: 0, breakIndex: -1, confirmedIndex: -1,
        touchVolumes: [bars[pivot.index].volume / (mean(bars.slice(Math.max(0, pivot.index - 20), pivot.index).map((b) => b.volume)) || 1)],
      })
    }
    for (const zone of zones) {
      if (zone.status === 'INVALIDATED') continue
      const sign = zone.originalKind === 'high' ? 1 : -1
      const beyond = sign * (bar.close - zone.price) > (zone.high - zone.low) / 2 + a * cfg.breakATR
      const inside = sign * (bar.close - zone.price) < -(zone.high - zone.low) / 2
      const touched = bar.high >= zone.low && bar.low <= zone.high
      const departed = (zone.kind === 'high' ? zone.price - bar.close : bar.close - zone.price) >= a * cfg.reactionATR
      if (departed && !zone.departed) { zone.departed = true; zone.reactions++ }
      if (touched && zone.departed && i - zone.lastIndex >= cfg.independentBars) {
        zone.touches++; zone.lastTouch = bar.time; zone.lastIndex = i; zone.departed = false
        const baseline = mean(bars.slice(Math.max(0, i - 20), i).map((b) => b.volume))
        if (baseline > 0) zone.touchVolumes.push(bar.volume / baseline)
      }
      if (zone.breakTime === null && beyond) {
        zone.breakTime = bar.time; zone.breakIndex = i; zone.beyond = 1; zone.status = 'BREAKOUT'
      } else if (zone.breakTime !== null) {
        if (inside) {
          zone.status = 'FALSE_BREAKOUT'; zone.roleReversed = false; zone.kind = zone.originalKind
          if (i - zone.breakIndex > 12) zone.status = 'INVALIDATED'
        } else if (beyond) {
          if (zone.status === 'FALSE_BREAKOUT') { zone.breakIndex = i; zone.breakTime = bar.time; zone.beyond = 0; zone.confirmedAt = null; zone.confirmedIndex = -1 }
          zone.beyond++
          const baseline = mean(bars.slice(Math.max(0, i - 20), i).map((b) => b.volume))
          if (zone.beyond >= cfg.confirmCloses && baseline > 0 && bar.volume / baseline >= cfg.confirmRVOL && zone.confirmedAt === null) {
            zone.confirmedAt = bar.time; zone.confirmedIndex = i; zone.roleReversed = true
            zone.kind = zone.originalKind === 'high' ? 'low' : 'high'
          }
          zone.status = zone.confirmedAt !== null ? 'CONFIRMED' : 'BREAKOUT'
        } else { zone.beyond = 0 }
        if (zone.confirmedAt !== null && i > zone.confirmedIndex && touched && !inside) zone.status = 'RETEST'
      }
      if (i - zone.lastIndex > cfg.maxAge) zone.status = 'INVALIDATED'
    }
  }
  const price = bars.at(-1)?.close ?? 0, a = atr.at(-1) ?? 0
  return zones.map((z) => {
    z.volumeRatio = mean(z.touchVolumes)
    z.distancePct = price > 0 ? Math.abs(price - z.price) / price * 100 : 0
    z.distanceATR = a > 0 ? Math.abs(price - z.price) / a : Infinity
    z.score = Math.round(clamp(15 + Math.min(5, z.touches) * 9 + Math.min(4, z.reactions) * 5 + Math.min(2, z.volumeRatio) * 5 + 10 * Math.max(0, 1 - (bars.length - 1 - z.lastIndex) / cfg.maxAge)))
    if (z.breakTime === null && z.status !== 'INVALIDATED') z.status = z.distanceATR <= cfg.nearATR ? 'APPROACHING' : 'FORMING'
    const { lastIndex: _last, departed: _departed, beyond: _beyond, breakIndex: _break, confirmedIndex: _confirmed, touchVolumes: _volumes, ...zone } = z
    return zone
  }).sort((a, b) => b.score - a.score).filter((zone, index, all) => all.slice(0, index).every((other) => other.kind !== zone.kind || Math.abs(other.price - zone.price) > a * cfg.zoneATR * 2))
}
