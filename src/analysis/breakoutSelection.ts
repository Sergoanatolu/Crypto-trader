import type { Bar } from '../levels.ts'
import type { Direction, ScanMarket, ScanRow, Zone } from './types.ts'
import type { RadarReason } from './radarDiagnostics.ts'

export const selectionDefaults = {
  enabled: true, minTrades: 2_000_000, leadersPct: 10, growthMin: 20, growthMax: 40,
  cascadeAlt: 0.5, cascadeMajor: 0.2, baseCloses: 3,
}
export type Selection = typeof selectionDefaults

export function decodeSelection(input?: Partial<Selection>): Selection {
  const result = { ...selectionDefaults, enabled: input?.enabled !== false }
  for (const key of Object.keys(result) as (keyof Selection)[]) {
    if (key === 'enabled') continue
    const value = input?.[key]
    if (value == null || !Number.isFinite(value)) continue
    if (key === 'minTrades') result[key] = Math.max(1, Math.min(1e9, Math.floor(value)))
    else if (key === 'baseCloses') result[key] = Math.max(2, Math.min(5, Math.floor(value)))
    else if (key === 'leadersPct') result[key] = Math.max(1, Math.min(100, value))
    else result[key] = Math.max(0, Math.min(key.startsWith('cascade') ? 2 : 1000, value))
  }
  result.growthMax = Math.max(result.growthMin, result.growthMax)
  return result
}

// Rank a complete ticker snapshot once, never an individual pair in isolation.
export function rankGainers<T extends ScanMarket>(markets: T[], now: number) {
  const movers = markets.filter((m) => m.change > 0 && Number.isFinite(m.change)
    && m.observedAt != null && now - m.observedAt <= 60_000 && m.observedAt <= now)
    .sort((a, b) => b.change - a.change)
  const rank = new Map<string, number>()
  let first = 0
  movers.forEach((market, i) => {
    if (i && market.change !== movers[i - 1].change) first = i
    rank.set(market.symbol, 100 * first / movers.length)
  })
  return markets.map((market) => ({ ...market, gainerPct: rank.get(market.symbol) }))
}

export type Activity = Pick<ScanMarket, 'tradeCount' | 'gainerPct' | 'peakChange'>
export function activityOf(m: ScanMarket) {
  return { quoteVolume: m.quoteVolume, change: m.change, tradeCount: m.tradeCount, gainerPct: m.gainerPct,
    peakChange: m.peakChange, marketObservedAt: m.observedAt }
}

export function marketRejections(row: Activity & Pick<ScanRow, 'change' | 'quoteVolume' | 'direction' | 'marketObservedAt'>,
  now: number, volume: number, rules: Selection): RadarReason[] {
  const reasons: RadarReason[] = []
  if (!Number.isFinite(row.quoteVolume) || row.quoteVolume < volume) reasons.push('turnover')
  if (!rules.enabled) return reasons
  if (row.marketObservedAt == null || !Number.isFinite(row.marketObservedAt) || now - row.marketObservedAt > 60_000
    || row.marketObservedAt > now || !Number.isFinite(row.change)) return [...reasons, 'ticker-unavailable']
  if (row.tradeCount == null || !Number.isSafeInteger(row.tradeCount) || row.tradeCount < 0) reasons.push('trades-unavailable')
  else if (row.tradeCount < rules.minTrades) reasons.push('few-trades')
  const inBand = (value: number) => value >= rules.growthMin && value <= rules.growthMax
  if (row.direction === 'LONG') {
    if (!(row.change > 0 && inBand(row.change))) reasons.push('growth-range')
    if (row.gainerPct == null || !(row.gainerPct >= 0 && row.gainerPct < rules.leadersPct)) reasons.push('not-leader')
  } else if (row.change >= 0 && !(row.peakChange != null && inBand(row.peakChange) && row.peakChange > row.change)) {
    reasons.push('short-context')
  }
  return reasons
}

export type PastBreak = { at: number; direction: Direction; major: boolean; clean: boolean; returned: boolean }
// Only classify a past crossing once the next three 5m candles have CLOSED.
// One impulse through several levels counts once, including failed attempts.
export function priorBreaks(events: { index: number; zone: Pick<Zone, 'originalKind' | 'low' | 'high' | 'touches'> }[],
  bars: Bar[], atr: number[]) {
  const samples: PastBreak[] = []
  for (const { index, zone } of events) {
    if (index + 3 >= bars.length || index < 1 || !(atr[index - 1] > 0)) continue
    const long = zone.originalKind === 'high', edge = long ? zone.high : zone.low
    const sign = long ? 1 : -1
    const closes = bars.slice(index + 1, index + 4).map((b) => sign * (b.close - edge))
    // A small continuation that holds outside the zone is inconclusive.
    // Only a real return or repeated closes back in the zone count against it.
    const returned = closes.some((distance) => distance < -(zone.high - zone.low))
      || closes.filter((distance) => distance <= 0).length >= 2
    const clean = closes.every((distance) => distance > 0) && Math.max(...closes) >= atr[index - 1]
    const at = bars[index].time
    const previous = samples.at(-1)
    if (previous && previous.at === at && previous.direction === (long ? 'LONG' : 'SHORT')) {
      previous.clean &&= clean
      previous.returned ||= returned
      previous.major ||= zone.touches >= 3
    } else samples.push({ at, direction: long ? 'LONG' : 'SHORT', major: zone.touches >= 3, clean, returned })
  }
  return samples
}

export function approachBase(bars: Bar[], zone: Zone, atr: number) {
  const recent = bars.slice(-5)
  if (recent.length < 5 || !(atr > 0)) return 0
  const sign = zone.originalKind === 'high' ? 1 : -1
  // Count actual closes on the approach side, not wicks or extra "touches".
  let held = 0
  for (let i = recent.length - 1; i >= 0; i--) {
    const distance = sign * (zone.price - recent[i].close)
    if (distance < 0 || distance > atr || recent[i].time < zone.createdAt) break
    held++
  }
  return held
}

export function selectionEvidence(row: ScanRow, rules: Selection) {
  const context = row.weeklyContext
  const history = context?.previousBreaks ?? []
  const clean = history.filter((event) => event.clean)
  const returns = history.filter((event) => event.returned).length
  const major = row.symbol === 'BTCUSDT' || row.symbol === 'ETHUSDT'
  const gap = context?.nextLevelPct
  const cascade = gap != null && gap > 0 && gap <= (major ? rules.cascadeMajor : rules.cascadeAlt)
  const roundStep = 10 ** (Math.floor(Math.log10(row.level.price)) - 2)
  const round = Math.round(row.level.price / roundStep) * roundStep
  const roundLevel = round >= row.level.low && round <= row.level.high
  const base = row.structure?.evidence?.baseCloses ?? 0
  const higher = context?.higherFrames ?? []
  const rejected: RadarReason[] = []
  if (row.boundaryType !== 'horizontal' || row.level.projection) rejected.push('not-horizontal')
  if (!higher.length) rejected.push('no-higher-level')
  if (returns >= 2 && returns * 2 > history.length) rejected.push('choppy-breaks')
  if (base < rules.baseCloses) rejected.push('no-base')
  return { rejected, higher, base, cascade, gap, roundLevel, samples: history.length,
    returns, clean: clean.length, cleanMajor: clean.filter((event) => event.major).length }
}

// Preferences only order rows that passed the hard filters. No rating bonus.
export function selectionPriority(row: ScanRow) {
  const setup = row.radar?.selection
  if (!setup) return 0
  const flow = row.radar?.orderFlow
  return Number(row.quoteVolume >= 200_000_000) + Number(row.quoteVolume >= 300_000_000)
    + Number(setup.cascade) + Number(setup.roundLevel) + Number(setup.clean > setup.samples / 2)
    + Number(Boolean(flow?.supports)) + Number((flow?.wallUSDT ?? 0) > 0 && (flow?.tradedUSDT ?? 0) > 0
      && !flow?.absorbed && !flow?.replenishing)
}
