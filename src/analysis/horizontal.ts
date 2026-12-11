import type { Bar } from '../levels.ts'
import type { Pivot, Zone } from './types.ts'
import { analysisConfig as defaults, frameSeconds, type AnalysisConfig } from './config.ts'
import { withLevelQuality } from './levelQuality.ts'
import { mean } from './math.ts'
import { confirmedCandleMark } from './breakoutEvidence.ts'

// Process confirmations and candles in timestamp order. A pivot becomes available
// only at i + radius; its wick time is an anchor, never a historical signal time.
export function horizontalLevels(bars: Bar[], atr: number[], pivots: Pivot[], frame: string, cfg: AnalysisConfig = defaults, tickSize = 0, tickBuffer = 0): Zone[] {
  type Internal = Zone & { lastIndex: number; departed: boolean; leftAfterBreak: boolean; reactionCounted: boolean; beyond: number; breakIndex: number; confirmedIndex: number; touchVolumes: number[]; reactionStrengths: number[]; deviations: number[]; violations: number; observations: number }
  const zones: Internal[] = []
  const volumeBaseline: number[] = []
  let rollingVolume = 0
  for (let i = 0; i < bars.length; i++) {
    volumeBaseline.push(i >= 20 ? Math.max(0, rollingVolume / 20) : 0)
    rollingVolume += bars[i].volume - (i >= 20 ? bars[i - 20].volume : 0)
  }
  let cursor = 0
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i], a = atr[i]
    if (a <= 0) continue
    while (cursor < pivots.length && pivots[cursor].confirmedAt === i) {
      const pivot = pivots[cursor++]
      const tolerance = Math.max(tickSize, pivot.atr * cfg.zoneATR)
      const baseline = volumeBaseline[pivot.index]
      // A bounded zone prevents chaining a long staircase into one price level.
      const existing = zones.find((z) => z.originalKind === pivot.kind && z.status !== 'INVALIDATED' && pivot.price >= z.low && pivot.price <= z.high)
      if (existing) existing.deviations.push(Math.abs(pivot.price - existing.price) / tolerance)
      else zones.push({
        id: `${frame}:${pivot.kind}:${pivot.time}`, price: pivot.price, low: pivot.price - tolerance, high: pivot.price + tolerance,
        kind: pivot.kind, originalKind: pivot.kind, createdAt: bar.time + frameSeconds(frame), anchorTime: pivot.time,
        lastTouch: pivot.time, touches: 1, reactions: 1, volumeRatio: 0, score: 0, status: 'FORMING', roleReversed: false,
        breakTime: null, confirmedAt: null, distancePct: 0, distanceATR: 0, frame,
        lastIndex: pivot.index, departed: false, leftAfterBreak: false, reactionCounted: true, beyond: 0, breakIndex: -1, confirmedIndex: -1, reactionStrengths: [], deviations: [], violations: 0, observations: 0, touchTimes: [pivot.time],
        touchVolumes: baseline > 0 ? [bars[pivot.index].volume / baseline] : [],
      })
    }
    for (const zone of zones) {
      if (zone.status === 'INVALIDATED') continue
      const sign = zone.originalKind === 'high' ? 1 : -1
      const outside = sign * (bar.close - zone.price) > (zone.high - zone.low) / 2
      const beyond = sign * (bar.close - zone.price) > (zone.high - zone.low) / 2 + Math.max(a * cfg.breakATR, tickSize * tickBuffer)
      const inside = sign * (bar.close - zone.price) < -(zone.high - zone.low) / 2
      const touched = bar.high >= zone.low && bar.low <= zone.high
      const departure = (zone.kind === 'high' ? zone.price - bar.close : bar.close - zone.price) / a
      if (zone.breakTime === null) { zone.observations++; if (beyond) zone.violations++ }
      const edgeDistance = departure - (zone.high - zone.low) / (2 * a)
      const departed = !touched && edgeDistance >= cfg.touchDepartureATR
      if (departed) zone.departed = true
      if (departed && departure >= cfg.reactionATR && !zone.reactionCounted) { zone.reactions++; zone.reactionStrengths.push(departure); zone.reactionCounted = true }
      if (touched && zone.departed) {
        zone.departed = false
        if (i - zone.lastIndex >= cfg.independentBars) {
          zone.touches++; zone.touchTimes!.push(bar.time); zone.lastTouch = bar.time; zone.lastIndex = i; zone.reactionCounted = false
          if (volumeBaseline[i] > 0) zone.touchVolumes.push(bar.volume / volumeBaseline[i])
        }
      }
      const previousInside = i > 0 && sign * (bars[i - 1].close - zone.price) <= (zone.high - zone.low) / 2
      if (zone.breakTime === null && outside && previousInside && bar.time >= zone.createdAt) {
        zone.breakTime = bar.time + frameSeconds(frame); zone.breakIndex = i; zone.beyond = beyond ? 1 : 0; zone.status = 'BREAKOUT'
        zone.breakMark = confirmedCandleMark(bar.time, zone.breakTime, bar.close)
        const baseline = volumeBaseline[i]
        zone.confirmation = { closes: zone.beyond, rvol: i >= 20 && baseline > 0 ? bar.volume / baseline : null,
          penetrationATR: (sign * (bar.close - zone.price) - (zone.high - zone.low) / 2) / a, preserved: 1, samples: 1 }
        if (beyond && cfg.confirmCloses === 1 && (zone.confirmation.rvol ?? -1) >= cfg.confirmRVOL) {
          zone.confirmedAt = zone.breakTime; zone.confirmedIndex = i; zone.status = 'CONFIRMED'
        }
      } else if (zone.breakTime !== null) {
        if (zone.status === 'FALSE_BREAKOUT') {
          if (i - zone.breakIndex > cfg.model.lifecycle.falseBars) zone.status = 'INVALIDATED'
          continue
        }
        if (inside) {
          zone.status = 'FALSE_BREAKOUT'; zone.roleReversed = false; zone.kind = zone.originalKind
          if (i - zone.breakIndex > cfg.model.lifecycle.falseBars) zone.status = 'INVALIDATED'
        } else if (beyond) {
          zone.beyond++
          const baseline = volumeBaseline[i]
          if (zone.confirmedAt === null) zone.confirmation = { ...zone.confirmation, closes: zone.beyond, rvol: i >= 20 && baseline > 0 ? bar.volume / baseline : null }
          if (zone.beyond >= cfg.confirmCloses && i >= 20 && baseline > 0 && bar.volume / baseline >= cfg.confirmRVOL && zone.confirmedAt === null) {
            zone.confirmedAt = bar.time + frameSeconds(frame); zone.confirmedIndex = i
          }
          zone.status = zone.confirmedAt !== null ? 'CONFIRMED' : 'BREAKOUT'
        } else { zone.beyond = 0; if (zone.confirmedAt === null && zone.confirmation) zone.confirmation.closes = 0 }
        if (zone.confirmation) {
          zone.confirmation.samples = (zone.confirmation.samples ?? 0) + 1
          zone.confirmation.preserved = (zone.confirmation.preserved ?? 0) + Number(outside)
        }
        if (zone.confirmedAt !== null && i > zone.confirmedIndex && zone.leftAfterBreak && touched && !inside) {
          zone.status = 'RETEST'
          zone.retestAt = bar.time + frameSeconds(frame)
          zone.retestMark = confirmedCandleMark(bar.time, zone.retestAt, bar.close)
          zone.leftAfterBreak = false
          if (beyond) { zone.roleReversed = true; zone.kind = zone.originalKind === 'high' ? 'low' : 'high' }
        }
      }
      if (zone.breakTime !== null && (zone.originalKind === 'high' ? bar.low > zone.high : bar.high < zone.low)) zone.leftAfterBreak = true
      if (i - zone.lastIndex > cfg.maxAge) zone.status = 'INVALIDATED'
    }
  }
  const price = bars.at(-1)?.close ?? 0, a = atr.at(-1) ?? 0
  const ranked = zones.map((z) => {
    z.volumeRatio = mean(z.touchVolumes)
    z.distancePct = price > 0 ? Math.abs(price - z.price) / price * 100 : 0
    z.distanceATR = a > 0 ? Math.abs(price - z.price) / a : Infinity
    const quality = cfg.model.levelQuality
    const reliability = 1 - Math.exp(-z.touches / quality.touchScale)
    const response = Math.min(1, z.reactions / Math.max(1, z.touches)) * (1 - Math.exp(-(mean(z.reactionStrengths) || cfg.reactionATR) / quality.reactionScaleATR))
    const recency = Math.exp(-(bars.length - 1 - z.lastIndex) / cfg.maxAge)
    const duration = Math.min(1, (z.lastTouch - z.anchorTime) / ((bars[1]?.time - bars[0]?.time || 1) * quality.durationBars))
    if (z.breakTime === null && z.status !== 'INVALIDATED') z.status = z.distanceATR <= cfg.nearATR ? 'APPROACHING' : 'WATCHING'
    const { lastIndex: _last, departed: _departed, leftAfterBreak: _left, reactionCounted: _counted, beyond: _beyond, breakIndex: _break, confirmedIndex: _confirmed, touchVolumes, reactionStrengths, deviations, violations, observations, ...zone } = z
    return withLevelQuality(zone, cfg, {
      touches: reliability * 100,
      reaction: reactionStrengths.length ? response * 100 : null,
      volume: touchVolumes.length ? (1 - Math.exp(-z.volumeRatio / quality.volumeScale)) * 100 : null,
      recency: recency * 100,
      duration: duration * 100,
      geometry: deviations.length ? Math.max(0, 1 - mean(deviations) - violations / Math.max(1, observations)) * 100 : null,
    })
  }).sort((a, b) => Number(a.status === 'INVALIDATED') - Number(b.status === 'INVALIDATED') || b.score - a.score)
  const selected: Zone[] = []
  for (const zone of ranked) {
    const overlaps = selected.some((other) => other.originalKind === zone.originalKind
      && Math.max(other.low, zone.low) <= Math.min(other.high, zone.high))
    if (!overlaps) selected.push(zone)
  }
  return selected
}
