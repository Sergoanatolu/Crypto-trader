import type { Bar } from '../levels.ts'
import type { Pivot, Zone } from './types.ts'
import { analysisConfig as defaults, frameSeconds, type AnalysisConfig } from './config.ts'
import { withLevelQuality } from './levelQuality.ts'
import { mean } from './math.ts'
import { confirmedCandleMark } from './breakoutEvidence.ts'
import { detectorConfig, TouchDetector, touchTolerance } from './touches.ts'

// Process confirmations and candles in timestamp order. A pivot becomes available
// only at i + radius; its wick time is an anchor, never a historical signal time.
export function horizontalLevels(bars: Bar[], atr: number[], pivots: Pivot[], frame: string, cfg: AnalysisConfig = defaults, tickSize = 0, tickBuffer = 0, contactAtr = atr, weekly = false,
  onBreak?: (index: number, zone: Zone) => void): Zone[] {
  type Internal = Zone & { detector: TouchDetector; lastIndex: number; leftAfterBreak: boolean; beyond: number; breakIndex: number; confirmedIndex: number; violations: number; observations: number }
  let zones: Internal[] = []
  const volumeBaseline: number[] = []
  let rollingVolume = 0
  for (let i = 0; i < bars.length; i++) {
    volumeBaseline.push(i >= 20 ? Math.max(0, rollingVolume / 20) : 0)
    rollingVolume += bars[i].volume - (i >= 20 ? bars[i - 20].volume : 0)
  }
  let cursor = 0
  const step = frameSeconds(frame), contactCfg = detectorConfig(cfg)
  const testBar = (zone: Internal, index: number) => {
    const baseline = volumeBaseline[index]
    const touch = zone.detector.observe(bars[index], contactAtr[index], baseline > 0 ? bars[index].volume / baseline : null)
    if (touch) {
      zone.touches++; zone.reactions++; zone.lastTouch = touch.at
      zone.lastIndex = index
    }
  }
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i], a = atr[i]
    // A broken boundary must not prevent a new, independently tested level
    // from forming at the same price later in the week.
    if (weekly && i % 32 === 0) zones = zones.filter((z) => z.status !== 'INVALIDATED'
      && (z.breakTime === null || i - z.breakIndex <= cfg.model.lifecycle.activeBars || z.confirmedAt !== null))
    if (a <= 0) continue
    while (cursor < pivots.length && pivots[cursor].confirmedAt === i) {
      const pivot = pivots[cursor++]
      if (contactAtr !== atr && bars.length >= cfg.history && pivot.index < cfg.touchATRPeriod) continue
      const tolerance = touchTolerance(contactAtr[pivot.index], tickSize, contactCfg)
      // A bounded zone prevents chaining a long staircase into one price level.
      const existing = zones.find((z) => z.originalKind === pivot.kind && z.status !== 'INVALIDATED'
        && (!weekly || !z.swept && z.breakTime === null) && pivot.price >= z.low && pivot.price <= z.high)
      if (existing) continue
      const detector = new TouchDetector({ kind: pivot.kind, width: tolerance, center: () => pivot.price, knownAt: bar.time + step }, contactCfg, tickSize, step)
      const zone: Internal = {
        id: `${frame}:${pivot.kind}:${pivot.time}`, price: pivot.price, low: pivot.price - tolerance, high: pivot.price + tolerance,
        kind: pivot.kind, originalKind: pivot.kind, createdAt: bar.time + frameSeconds(frame), anchorTime: pivot.time,
        lastTouch: pivot.time, touches: 0, reactions: 0, volumeRatio: 0, score: 0, status: 'FORMING', roleReversed: false,
        breakTime: null, confirmedAt: null, distancePct: 0, distanceATR: 0, frame,
        detector, lastIndex: pivot.index, leftAfterBreak: false, beyond: 0, breakIndex: -1, confirmedIndex: -1, violations: 0, observations: 0,
      }
      for (let j = pivot.index; j < i; j++) testBar(zone, j)
      zones.push(zone)
    }
    for (const zone of zones) {
      if (zone.status === 'INVALIDATED') continue
      const sign = zone.originalKind === 'high' ? 1 : -1
      const outside = sign * (bar.close - zone.price) > (zone.high - zone.low) / 2
      const beyond = sign * (bar.close - zone.price) > (zone.high - zone.low) / 2 + Math.max(a * cfg.breakATR, tickSize * tickBuffer)
      const inside = sign * (bar.close - zone.price) < -(zone.high - zone.low) / 2
      const touched = bar.high >= zone.low && bar.low <= zone.high
      if (zone.breakTime === null) {
        if (weekly && !outside && sign * (bar[zone.originalKind] - zone.price) > (zone.high - zone.low) / 2) zone.swept = true
        zone.observations++
        if (beyond) zone.violations++
        if (!outside) testBar(zone, i)
      }
      const previousInside = i > 0 && sign * (bars[i - 1].close - zone.price) <= (zone.high - zone.low) / 2
      if (zone.breakTime === null && outside && previousInside && bar.time >= zone.createdAt) {
        if (!zone.swept && zone.touches >= 2) onBreak?.(i, zone)
        zone.detector.finish()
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
  const ranked = zones.filter((z) => !weekly || z.status !== 'INVALIDATED' && z.touches >= cfg.minTouches).map((z) => {
    const touchHistory = z.detector.history(), contacts = touchHistory.valid
    const touchVolumes = contacts.flatMap((touch) => touch.volumeRatio === null ? [] : [touch.volumeRatio])
    z.volumeRatio = mean(touchVolumes)
    z.distancePct = price > 0 ? Math.abs(price - z.price) / price * 100 : 0
    z.distanceATR = a > 0 ? Math.abs(price - z.price) / a : Infinity
    const quality = cfg.model.levelQuality
    const reliability = 1 - Math.exp(-z.touches / quality.touchScale)
    // The first qualifying departure fixes the contact forever. Separately
    // measure the observed reaction up to the next attack, capped at one ATR
    // period. Never credit the breakout move itself or change confirmedAt.
    const responses = weekly ? contacts.map((touch) => {
      let reaction = touch.reactionATR
      const start = (touch.at - bars[0].time) / step
      const next = touchHistory.attacks.find((at) => at > touch.at) ?? Infinity
      const stop = Math.min(bars.length, start + cfg.touchATRPeriod + 1, z.breakIndex < 0 ? Infinity : z.breakIndex)
      for (let j = start + 1; j < stop && bars[j].time < next; j++) {
        const depth = z.originalKind === 'high' ? z.low - bars[j].close : bars[j].close - z.high
        reaction = Math.max(reaction, depth / contactAtr[start])
      }
      return 1 - Math.exp(-reaction / quality.reactionScaleATR)
    }) : undefined
    const response = responses ? mean(responses) : 1 - Math.exp(-mean(contacts.map((touch) => touch.reactionATR)) / quality.reactionScaleATR)
    const recency = Math.exp(-(bars.length - 1 - z.lastIndex) / cfg.maxAge)
    const duration = Math.min(1, (z.lastTouch - z.anchorTime) / ((bars[1]?.time - bars[0]?.time || 1) * quality.durationBars))
    if (z.breakTime === null && z.status !== 'INVALIDATED') z.status = z.distanceATR <= cfg.nearATR ? 'APPROACHING' : 'WATCHING'
    const { detector: _detector, lastIndex: _last, leftAfterBreak: _left, beyond: _beyond, breakIndex: _break, confirmedIndex: _confirmed, violations, observations, ...zone } = z
    return withLevelQuality({ ...zone, touchHistory, touchTimes: contacts.map((touch) => touch.at) }, cfg, {
      touches: reliability * 100,
      reaction: contacts.length ? response * 100 : null,
      volume: touchVolumes.length ? (1 - Math.exp(-z.volumeRatio / quality.volumeScale)) * 100 : null,
      recency: recency * 100,
      duration: duration * 100,
      geometry: contacts.length ? Math.max(0, 1 - mean(contacts.map((touch) => touch.deviation)) - violations / Math.max(1, observations)) * 100 : null,
    })
  }).sort((a, b) => Number(a.status === 'INVALIDATED') - Number(b.status === 'INVALIDATED')
    || (weekly ? Number(Boolean(a.swept)) - Number(Boolean(b.swept)) || Number(b.touches >= 3) - Number(a.touches >= 3) : 0)
    || b.score - a.score)
  const selected: Zone[] = []
  for (const zone of ranked) {
    const overlaps = selected.some((other) => other.originalKind === zone.originalKind
      && (!weekly || (zone.breakTime === null) === (other.breakTime === null))
      && Math.max(other.low, zone.low) <= Math.min(other.high, zone.high))
    if (!overlaps) selected.push(zone)
  }
  return selected
}
