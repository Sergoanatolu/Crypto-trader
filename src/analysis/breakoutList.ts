import { activityOf, marketRejections, selectionPriority } from './breakoutSelection.ts'
import { breakoutEventAt, distanceToBoundary, qualifies, type HunterPolicy } from './hunter.ts'
import { boundaryDistance, isWarning, lateEntry, type RadarPolicy } from './preBreakout.ts'
import { relatedLevels, topSetups } from './runtime.ts'
import type { ScanMarket, ScanRow } from './types.ts'

export function collectBreakouts(entries: Record<string, ScanRow[]>, markets: ReadonlyMap<string, ScanMarket>,
  policy: HunterPolicy, radar: RadarPolicy, now: number,
  ranks: ReadonlyMap<string, { probability: number; at: number }>) {
  const preparing: ScanRow[] = [], crossed: ScanRow[] = []
  for (const batch of Object.values(entries)) for (const item of batch) {
    if (!isWarning(item.status) && item.status !== 'BREAKOUT' && item.status !== 'CONFIRMED') continue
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
      preparing.push(row)
    } else if (stage === 'BREAKOUT') {
      const distance = boundaryDistance(row, row.livePrice ?? row.price, now)
      if (distance.difference < 0 && !lateEntry(row, distance, radar)) crossed.push(row)
    }
  }
  const rank = (row: ScanRow) => {
    const stored = row.signalId && ranks.get(row.signalId)
    return stored && now - stored.at < 30000 ? stored.probability : 0
  }
  // A live crossing supersedes a slower timeframe's warning. The two
  // stages have different scores, so never compare those scores directly.
  const events = topSetups(crossed, true, true, true)
    .sort((a, b) => breakoutEventAt(b)! - breakoutEventAt(a)!)
  const warnings = topSetups(preparing.filter((row) => !events.some((event) =>
    (event.signalId && event.signalId === row.signalId) || relatedLevels(row, event))), true, true, true)
    .sort((a, b) => Number(b.boundaryType === 'horizontal') - Number(a.boundaryType === 'horizontal')
      || selectionPriority(b) - selectionPriority(a) || rank(b) - rank(a))
  const rows = [...warnings, ...events]
  return { rows, early: warnings.length, duplicates: preparing.length + crossed.length - rows.length }
}
