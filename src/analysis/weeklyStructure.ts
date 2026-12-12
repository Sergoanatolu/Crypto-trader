import type { Bar } from '../levels.ts'
import { analysisConfig, frameSeconds, type AnalysisConfig } from './config.ts'
import { horizontalLevels } from './horizontal.ts'
import { rangeBoundaries, trackBoundary } from './boundaries.ts'
import { trendLines } from './formations.ts'
import { hunterDefaults } from './hunter.ts'
import { atrSeries, confirmedPivots, validateBars } from './math.ts'
import { touchATRSeries } from './touches.ts'
import type { Zone } from './types.ts'

export const structureFrames = ['1m', '5m', '15m', '1H', '4H'] as const
export const levelFrames = ['5m', '15m', '1H', '4H'] as const
export const structureHours = 168
export const structureWindows = { historyHours: structureHours, mediumHours: 72, freshnessHours: 24, setupHours: 6, pressureMinutes: 60, finalMinutes: 30 }
export type StructureWindows = typeof structureWindows
export const structurePadding = 4 * 3600 - 60
export const closeAt = (at: number, step: number) => Math.floor(at / step) * step

export function aggregateClosed(minutes: readonly Bar[], frame: string, at: number, hours = structureHours, sourceStep = 60): Bar[] {
  const step = frameSeconds(frame), end = closeAt(at, step)
  const from = end - Math.floor(hours * 3600 / step) * step
  const result: Bar[] = []
  let bucket: Bar | undefined, next = 0, last = -Infinity
  for (const bar of minutes) {
    if (bar.time < from) continue
    if (bar.time >= end) break
    if (bar.time <= last) continue
    last = bar.time
    if (bar.time % step === 0) { bucket = { ...bar }; next = bar.time + sourceStep }
    else if (bucket && bar.time === next) {
      bucket.high = Math.max(bucket.high, bar.high)
      bucket.low = Math.min(bucket.low, bar.low)
      bucket.close = bar.close
      bucket.volume += bar.volume
      bucket.quoteVolume = bucket.quoteVolume == null || bar.quoteVolume == null ? undefined : bucket.quoteVolume + bar.quoteVolume
      bucket.takerBuyVolume = bucket.takerBuyVolume == null || bar.takerBuyVolume == null ? undefined : bucket.takerBuyVolume + bar.takerBuyVolume
      next += sourceStep
    } else bucket = undefined
    if (bucket && next === bucket.time + step) { result.push(bucket); bucket = undefined }
  }
  return result
}

export function structureFromFive(bars: Bar[], at: number, tickSize?: number, cfg?: AnalysisConfig, hours = structureHours) {
  const end = closeAt(at, 300)
  const series = Object.fromEntries(levelFrames.map((frame) => [frame,
    frame === '5m' ? bars : aggregateClosed(bars, frame, end, hours, 300)]))
  const result = structureFromSeries(series, end, tickSize, cfg, hours)
  return result?.fiveMinuteCount === hours * 12 ? result : undefined
}

export type WeeklyStructure = {
  at: number; hours: number; high: number; low: number; levels: Zone[]
  fiveMinuteCount?: number
  recentMinutes?: Bar[]
}

export function structureFromSeries(series: Partial<Record<string, Bar[]>>, at: number,
  tickSize = 0, cfg: AnalysisConfig = analysisConfig, hours = structureHours): WeeklyStructure | undefined {
  const levels: Zone[] = []
  let high = -Infinity, low = Infinity, fiveMinuteCount = 0
  for (const frame of levelFrames) {
    const step = frameSeconds(frame), end = closeAt(at, step), count = Math.floor(hours * 3600 / step)
    if (count < Math.max(cfg.atrPeriod + 1, cfg.pivotRadius * 2 + 1)) continue
    const bars = (series[frame] ?? []).filter((bar) => bar.time >= end - count * step && bar.time < end)
    if (bars.length !== count || bars[0].time !== end - count * step || validateBars(bars, step).length) continue
    if (frame === '5m') fiveMinuteCount = count
    if (frame === '5m' || frame === '15m' && !fiveMinuteCount) for (const bar of bars) { high = Math.max(high, bar.high); low = Math.min(low, bar.low) }
    const atr = atrSeries(bars, cfg.atrPeriod), touchATR = touchATRSeries(bars, cfg.touchATRPeriod)
    const pivots = confirmedPivots(bars, atr, cfg)
    const candidates = horizontalLevels(bars, atr, pivots, frame, { ...cfg, maxAge: count }, tickSize, 1, touchATR, true)
    if (frame === '5m') {
      levels.push(...candidates)
      continue
    }
    if (frame === '15m') candidates.push(...rangeBoundaries(bars, atr, frame, cfg, tickSize, 0, 0, touchATR)
      .map(({ zone }) => ({ ...zone, formationOrigin: 'range' as const })))
    for (const trend of trendLines(bars, atr, pivots, cfg, end - cfg.model.radar.projectionBars * step, tickSize, touchATR)) {
      const width = trend.width ?? 0, geometry = trend.geometry ?? 0, createdAt = trend.availableAt ?? trend.from
      if (trend.touches < Math.max(3, cfg.minTouches) || width <= 0 || geometry < hunterDefaults.minTrendGeometry) continue
      candidates.push(trackBoundary({
        id: `${frame}:trend:${trend.id}`, frame, kind: trend.kind, originalKind: trend.kind, formationOrigin: 'trend',
        price: trend.startPrice, low: trend.startPrice - width, high: trend.startPrice + width, createdAt, anchorTime: trend.from,
        lastTouch: trend.touchTimes?.at(-1) ?? trend.from, touches: trend.touches, reactions: trend.touches, score: trend.score,
        touchTimes: trend.touchTimes, touchHistory: trend.touchHistory, distanceATR: 0, distancePct: 0,
        volumeRatio: 0, status: 'APPROACHING', breakTime: null, confirmedAt: null, roleReversed: false,
        projection: { at: trend.from, perSecond: trend.slope / step, geometry,
          until: (trend.lastTouchConfirmedAt ?? createdAt) + step * cfg.model.radar.projectionBars },
      }, bars, atr, cfg))
    }
    levels.push(...candidates.filter((zone) => zone.touches >= cfg.minTouches && zone.status !== 'INVALIDATED'))
  }
  if (!Number.isFinite(high) || series['5m'] && !fiveMinuteCount) return
  // Preserve one observed boundary and its own touch history. A union would widen its tolerance.
  const unique: Zone[] = []
  for (const zone of levels.sort((a, b) => Number(Boolean(a.formationOrigin)) - Number(Boolean(b.formationOrigin))
    || Number(Boolean(a.swept)) - Number(Boolean(b.swept))
    || Number(b.touches >= hunterDefaults.minTouches) - Number(a.touches >= hunterDefaults.minTouches)
    || Number(b.frame === '5m') - Number(a.frame === '5m')
    || b.score - a.score || frameSeconds(b.frame) - frameSeconds(a.frame))) {
    if (!unique.some((other) => !zone.projection && !other.projection && other.kind === zone.kind && other.originalKind === zone.originalKind
      && other.roleReversed === zone.roleReversed && (other.breakTime === null) === (zone.breakTime === null)
      && Math.abs(zone.price - other.price) <= Math.min(zone.high - zone.low, other.high - other.low) / 2)) unique.push(zone)
  }
  return { at, hours, high, low, levels: unique, fiveMinuteCount }
}

export function structureFromMinutes(minutes: Bar[], at: number, tickSize?: number, cfg?: AnalysisConfig, hours = structureHours) {
  const end = closeAt(at, 60), count = hours * 60
  const exact = minutes.filter(({ time }) => time >= end - count * 60 && time < end)
  if (exact.length !== count || exact[0].time !== end - count * 60 || validateBars(exact, 60).length) return
  const series = Object.fromEntries(levelFrames.map((frame) => [frame, aggregateClosed(minutes, frame, at, hours)]))
  const structure = structureFromSeries(series, at, tickSize, cfg, hours)
  if (structure) {
    structure.recentMinutes = exact.slice(-180)
    structure.high = exact.reduce((high, bar) => Math.max(high, bar.high), -Infinity)
    structure.low = exact.reduce((low, bar) => Math.min(low, bar.low), Infinity)
  }
  return structure
}
