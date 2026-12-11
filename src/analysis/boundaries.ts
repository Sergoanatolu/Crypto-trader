import type { Bar } from '../levels.ts'
import { frameSeconds, type AnalysisConfig } from './config.ts'
import { detectConsolidation } from './formations.ts'
import { crossedBoundary, edgeAt } from './hunter.ts'
import { mean } from './math.ts'
import type { Consolidation, Zone } from './types.ts'
import { confirmedCandleMark, priceDrivesTrendCross } from './breakoutEvidence.ts'

export function trackBoundary(zone: Zone, bars: Bar[], atr: number[], cfg: AnalysisConfig, minBuffer = 0): Zone {
  const step = frameSeconds(zone.frame)
  const direction = zone.originalKind === 'high' ? 'LONG' : 'SHORT'
  const sign = direction === 'LONG' ? 1 : -1
  let breakIndex = -1, closes = 0, breakTime: number | null = null, confirmedAt: number | null = null
  let status: Zone['status'] = 'APPROACHING'
  let departed = false, confirmation: Zone['confirmation']
  let samples = 0, preserved = 0, penetrationATR = 0, retestAt: number | undefined
  let breakMark: Zone['breakMark'], retestMark: Zone['retestMark'], geometricCross = false
  const firstAvailable = Math.max(1, Math.ceil((zone.createdAt - bars[0].time) / step))
  for (let i = firstAvailable; i < bars.length; i++) {
    const bar = bars[i], at = bar.time + step, previous = bars[i - 1]
    if (bar.time < zone.createdAt || at > (zone.projection?.until ?? Infinity)) continue
    const edge = edgeAt(zone, direction, at), distance = sign * (bar.close - edge)
    if (breakIndex < 0) {
      if (!crossedBoundary(direction, previous.close, bar.close, edgeAt(zone, direction, bar.time), edge)) continue
      breakIndex = i
      breakTime = at
      breakMark = confirmedCandleMark(bar.time, at, bar.close)
      geometricCross = !priceDrivesTrendCross(zone, direction, previous.close, bar.close, bar.time, at,
        Math.max(atr[i] * cfg.breakATR, minBuffer))
      if (geometricCross) { status = 'BREAKOUT'; break }
      status = 'BREAKOUT'
      penetrationATR = distance / atr[i]
    }
    const inner = direction === 'LONG' ? edge - (zone.high - zone.low) : edge + (zone.high - zone.low)
    if (i > breakIndex && sign * (bar.close - inner) < 0) {
      status = i - breakIndex <= cfg.model.lifecycle.falseBars ? 'FALSE_BREAKOUT' : 'INVALIDATED'
      break
    }
    const buffered = distance > Math.max(atr[i] * cfg.breakATR, minBuffer)
    samples++
    if (distance > 0) preserved++
    if (confirmedAt === null) {
      closes = buffered ? closes + 1 : 0
      const baseline = i >= 20 ? mean(bars.slice(i - 20, i).map((item) => item.volume)) : 0
      const rvol = baseline > 0 ? bar.volume / baseline : null
      confirmation = { closes, rvol, penetrationATR, samples, preserved }
      if (closes >= cfg.confirmCloses && rvol !== null && rvol >= cfg.confirmRVOL) {
        confirmedAt = at
        status = 'CONFIRMED'
      }
    } else if (departed && (direction === 'LONG' ? bar.low <= edge : bar.high >= edge)) {
      status = 'RETEST'
      retestAt = at
      retestMark = confirmedCandleMark(bar.time, at, bar.close)
      departed = false
    } else if (status === 'RETEST' && buffered) {
      status = 'CONFIRMED'
    }
    if (confirmedAt !== null && (direction === 'LONG' ? bar.low > edge : bar.high < edge)) departed = true
    if (confirmation) { confirmation.samples = samples; confirmation.preserved = preserved }
  }
  const time = bars.at(-1)!.time + step
  const edge = edgeAt(zone, direction, time)
  const price = bars.at(-1)!.close
  return { ...zone, status, breakTime, confirmedAt, retestAt, breakMark, retestMark, geometricCross, confirmation, distancePct: Math.abs(price - edge) / price * 100,
    distanceATR: Math.abs(price - edge) / (atr.at(-1) || 1) }
}

export function rangeBoundaries(bars: Bar[], atr: number[], frame: string, cfg: AnalysisConfig, tick: number, trackDistance = 0, tickBuffer = 0) {
  const step = frameSeconds(frame), result: { range: Consolidation; zone: Zone }[] = []
  const decision = bars.at(-1)!.time + step, price = bars.at(-1)!.close
  // Only complete windows can propose boundaries. Anchor the cadence in exchange
  // time so a sliding cache or a browser restart cannot shift a formation ID.
  for (let i = Math.max(cfg.consolidationWindow - 1, bars.length - cfg.model.lifecycle.activeBars - 1); i < bars.length; i++) {
    if (Math.floor(bars[i].time / step) % 4 !== 0) continue
    const start = i + 1 - cfg.consolidationWindow
    const range = detectConsolidation(bars.slice(start, i + 1), atr.slice(start, i + 1), frame, cfg)
    if (!range || range.status !== 'CONSOLIDATION') continue
    const tolerance = Math.max(tick, atr[i] * cfg.zoneATR)
    for (const kind of ['high', 'low'] as const) {
      const center = range[kind], touches = kind === 'high' ? range.touchesHigh : range.touchesLow
      if (Math.abs(price - center) > Math.max(trackDistance, atr.at(-1)! * (cfg.model.radar.watchATR + 1))) continue
      const createdAt = bars[i].time + step
      const zone = trackBoundary({
        id: `${frame}:range:${kind}:${createdAt}`, frame, kind, originalKind: kind, price: center,
        low: center - tolerance, high: center + tolerance, createdAt, anchorTime: range.start,
        lastTouch: (kind === 'high' ? range.highTimes : range.lowTimes)?.at(-1) ?? range.start, touches, reactions: touches, score: range.score, volumeRatio: 0,
        breakTime: null, confirmedAt: null, roleReversed: false, status: 'CONSOLIDATION',
        distancePct: 0, distanceATR: 0, touchTimes: kind === 'high' ? range.highTimes : range.lowTimes,
      }, bars, atr, cfg, tick * tickBuffer)
      const touchTimes = new Set(zone.touchTimes)
      const volumeSamples = bars.slice(start, i + 1).flatMap((bar, index) => {
        const absolute = start + index
        if (absolute < 20 || !touchTimes.has(bar.time)) return []
        const baseline = mean(bars.slice(absolute - 20, absolute).map((item) => item.volume))
        return baseline > 0 ? [bar.volume / baseline] : []
      })
      zone.volumeRatio = volumeSamples.length ? mean(volumeSamples) : 0
      if (decision - createdAt > cfg.model.lifecycle.activeBars * step || zone.status === 'INVALIDATED') continue
      if (result.some((item) => item.zone.kind === kind && item.zone.low <= zone.high && zone.low <= item.zone.high)) continue
      result.push({ zone, range })
    }
  }
  return result
}
