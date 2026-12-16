import { activityOf, marketRejections, selectionPriority } from './breakoutSelection.ts'
import { upcomingBreakout } from './breakoutForecast.ts'
import { analysisConfig, type AnalysisConfig } from './config.ts'
import { beforeBoundaryCenter, breakoutEventAt, distanceToBoundary, hasCurrentLevel, isPreBreakout, qualifies, scannerLevel, type HunterPolicy } from './hunter.ts'
import { boundaryDistance, isWarning, lateEntry, type RadarPolicy } from './preBreakout.ts'
import { topSetups } from './runtime.ts'
import type { ScanMarket, ScanRow } from './types.ts'

// A crossing supersedes preparation for that same level. Independent
// warnings stay at the top of the visible list.
const precedence = { retest: 0, breakout: 1, ready: 2, near: 3, forecast: 4, level: 5 }
const displayOrder = { ready: 0, breakout: 1, retest: 2, near: 3, forecast: 4, level: 5 }
export type BreakoutItem = ScanRow & {
  listStage: keyof typeof precedence
  forecast?: ReturnType<typeof upcomingBreakout>
}

export function collectBreakouts(entries: Record<string, ScanRow[]>, markets: ReadonlyMap<string, ScanMarket>,
  policy: HunterPolicy, radar: RadarPolicy, now: number,
  ranks: ReadonlyMap<string, { probability: number; at: number }>, geometry: AnalysisConfig = analysisConfig) {
  const candidates: BreakoutItem[] = []
  for (const batch of Object.values(entries)) for (const item of batch) {
    if (item.status === 'LATE' || item.status === 'INVALIDATED' || item.status === 'FALSE_BREAKOUT') continue
    const market = markets.get(item.symbol)
    const quoteAt = market?.exchangeAt, price = market?.price
    const newer = quoteAt != null && quoteAt > (item.radar?.exchangeEventAt ?? item.updatedAt * 1000)
      && now - quoteAt <= radar.ttlMs && price != null && price > 0
    const row = newer ? { ...item, livePrice: price,
      level: { ...item.level, ...distanceToBoundary(item, price, quoteAt / 1000) } } : item
    const stage = qualifies(row, policy, now)
    if (stage === 'READY' && row.radar) {
      if (row.stabilityModelMissing || row.firstCrossAt != null || row.radar.rejected.length
        || now - row.radar.exchangeEventAt > radar.ttlMs) continue
      if (newer && (row.level.distanceATR > radar.limits.nearATR || row.level.distancePct > radar.maxDistancePct
        || row.level.distanceATR - row.radar.distanceATR > radar.limits.retreatATR)) continue
      if (radar.selection.enabled && (!row.radar.selection || !market
        || marketRejections({ ...activityOf(market), direction: row.direction }, now, policy.minVolume, radar.selection).length)) continue
      candidates.push({ ...row, listStage: 'ready' })
    } else if (stage === 'BREAKOUT') {
      const distance = boundaryDistance(row, row.livePrice ?? row.price, now)
      if (distance.difference < 0 && !lateEntry(row, distance, radar)) candidates.push({ ...row, listStage: 'breakout' })
    } else if (stage === 'RETEST') {
      candidates.push({ ...row, listStage: 'retest' })
    } else if (isPreBreakout(row) && !isWarning(row.status) && !row.stabilityModelMissing
      && !row.level.breakMark && row.firstCrossAt == null && row.radar?.crossedAt == null
      && beforeBoundaryCenter(row, row.livePrice ?? row.price, now / 1000)) {
      const forecast = row.forecastMotion && hasCurrentLevel(row, policy, now) ? upcomingBreakout(row, now) : undefined
      if (stage === 'NEAR LEVEL' && row.radar && now - row.radar.exchangeEventAt <= radar.ttlMs
        && (!newer || row.level.distanceATR <= radar.limits.nearATR
          && row.level.distanceATR - row.radar.distanceATR <= radar.limits.retreatATR)) {
        candidates.push({ ...row, listStage: 'near', forecast })
      } else if (forecast) {
        candidates.push({ ...row, listStage: 'forecast', forecast })
      } else if (scannerLevel(row, policy, geometry, now)) {
        candidates.push({ ...row, listStage: 'level' })
      }
    }
  }
  const rank = (row: ScanRow) => {
    const stored = row.signalId && ranks.get(row.signalId)
    return stored && now - stored.at < 30000 ? stored.probability : 0
  }
  const rows = topSetups(candidates, true, true, true, (row) => precedence[row.listStage])
  rows.sort((a, b) => {
    if (a.listStage !== b.listStage) return displayOrder[a.listStage] - displayOrder[b.listStage]
    if (a.listStage === 'ready') return Number(b.boundaryType === 'horizontal') - Number(a.boundaryType === 'horizontal')
      || selectionPriority(b) - selectionPriority(a) || rank(b) - rank(a)
    if (a.listStage === 'breakout' || a.listStage === 'retest') return breakoutEventAt(b)! - breakoutEventAt(a)!
    if (a.listStage === 'forecast') return a.forecast!.minutes - b.forecast!.minutes
    return a.level.distancePct - b.level.distancePct || b.levelScore - a.levelScore
  })
  return { rows, early: rows.filter(row => row.listStage === 'ready').length,
    crossed: rows.filter(row => row.listStage === 'breakout').length, duplicates: candidates.length - rows.length }
}
