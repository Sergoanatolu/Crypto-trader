import { analyzeMarket } from '../analysis/engine.ts'
import { analysisConfig, frameSeconds } from '../analysis/config.ts'
import { alignedContext, cvdSeries } from '../analysis/context.ts'
import { beforeBoundaryCenter, edgeAt, hunterDefaults, isPreBreakout } from '../analysis/hunter.ts'
import { crossedInBars, episodeId, isWarning, PreBreakoutMonitor, priorImpulse, radarDefaults } from '../analysis/preBreakout.ts'
import type { RadarReason } from '../analysis/radarDiagnostics.ts'
import type { Setup } from '../analysis/types.ts'
import type { Bar } from '../levels.ts'
import { closeAt, levelFrames, structureFromSeries, structureWindows, type WeeklyStructure } from '../analysis/weeklyStructure.ts'
import { minutePressure } from '../analysis/weeklyPressure.ts'

export const learningFrames = ['1m', '5m', '15m', '1H', '4H', '1D'] as const
export const horizons = [1, 3, 5, 10, 15, 30, 60] as const
export const featureNames = ['level', 'touches', 'age', 'distance', 'pullback', 'pressure', 'atrRatio', 'bandRatio',
  'rangeRatio', 'rvol', 'atrPct', 'space', 'slope', 'turnover', 'btcCorrelation', 'btcStrength', 'ethStrength',
  'delta', 'openInterest', 'funding', 'spread', 'flow', 'depthImbalance', 'wallAge', 'wallChange', 'wallMatched',
  'wallReplenished', 'absorption', 'trend', 'range', 'short', 'frame', 'shelfAttacks', 'shelfCadence',
  'weeklyRangeATR', 'weeklyRoomATR', 'originFrame', 'finalApproachATR'] as const
export type Features = (number | null)[]
export type MarketInputs = { btcCorrelation?: number | null; btcStrength?: number | null; ethStrength?: number | null;
  delta?: number | null; turnover?: number | null; oi?: number | null; funding?: number | null }
export type Pattern = {
  id: string; symbol: string; frame: string; at: number; direction: Setup['direction']; boundary: string; features: Features
  edge: number; atr: number; entry: number; stop: number; invalidation: number; screenReady: boolean; geometry: Setup['level']
  quality?: { validity: 'valid' | 'weak'; reasons: RadarReason[] }
}
export type Outcome = { cross: number | null; confirmed: boolean; success: number | null; falseBreak: number | null;
  invalidated: number | null; rebound: number | null; mfe: number; mae: number; closingR: number }
export type Example = Pattern & { outcomes: Outcome[]; bars: Bar[]; context?: Bar[];
  result?: 'successful' | 'false-breakout' | 'rebound' | 'missed' | 'uncertain' | 'consolidation' | 'invalidated' }
export type Series = { symbol: string; frame: string; bars: Bar[]; gaps: number }

const safe = (n: number | null | undefined) => n != null && Number.isFinite(n) ? n : null
export function makePattern(row: Setup, at: number, price: number, market: MarketInputs = {}): Pattern {
  const sign = row.direction === 'LONG' ? 1 : -1
  const edge = edgeAt(row.level, row.direction, at), atr = row.price * row.volatilityPct / 100
  const structure = row.structure, shape = structure?.evidence, pulls = shape?.pullbacks ?? []
  const book = row.marketFacts?.book
  const usable = book?.complete && book.availableAt <= at * 1000 && book.receivedAt <= at * 1000 && at * 1000 - book.receivedAt <= 5000 ? book : undefined
  const wall = usable?.densities?.filter((d) => d.side === (sign > 0 ? 'ask' : 'bid') && Math.abs(d.price - edge) <= atr * 0.5)
    .sort((a, b) => b.notional - a.notional)[0]
  const visibleDepth = usable ? usable.bidNotional + usable.askNotional : 0
  const analytics = row.marketFacts?.analytics
  const live = analytics && analytics.availableAt <= at * 1000 && at * 1000 - analytics.availableAt <= 300000 ? analytics : undefined
  const weekly = row.weeklyContext
  const raw: (number | null | undefined)[] = [row.levelScore, row.level.touches, Math.log1p(Math.max(0, at - row.level.createdAt)),
    sign * (edge - price) / atr, pulls.length >= 2 && pulls[0] > 0 ? 1 - pulls.at(-1)! / pulls[0] : null, shape?.directionShare,
    structure?.atrRatio, structure?.bbRatio, shape?.rangeRatio, row.rvol, row.volatilityPct, row.scenario?.freeSpaceATR,
    row.level.projection ? row.level.projection.perSecond * frameSeconds(row.frame) / atr : 0,
    market.turnover == null ? null : Math.log1p(market.turnover), market.btcCorrelation ?? live?.correlation,
    market.btcStrength ?? live?.relativeStrengthPct, market.ethStrength, market.delta ?? live?.cvdImbalance,
    market.oi ?? live?.oiChangePer5m, market.funding ?? live?.fundingRate, usable?.spreadPct, usable?.flow?.imbalance,
    usable && visibleDepth > 0 ? (usable.bidNotional - usable.askNotional) / visibleDepth : null, wall ? Math.log1p(wall.ageMs) : null,
    wall ? wall.change / wall.notional : null, wall?.matched == null ? null : wall.matched / wall.notional,
    wall?.replenished == null ? null : wall.replenished / wall.notional,
    usable?.flow ? Number((usable.flow.absorptionPrices ?? []).some((p) => Math.abs(p - edge) <= 0.5 * atr)) : null,
    Number(row.boundaryType === 'trend'), Number(row.boundaryType === 'range'), Number(sign < 0), Math.log(frameSeconds(row.frame)),
    shape?.shelf?.attacks, shape?.shelf?.cadenceRatio,
    weekly ? (weekly.high - weekly.low) / atr : null, weekly ? sign * ((sign > 0 ? weekly.high : weekly.low) - edge) / atr : null,
    weekly ? Math.log(frameSeconds(weekly.origin)) : null, weekly?.finalApproachATR]
  return { id: episodeId(row), frame: row.frame, symbol: row.symbol, direction: row.direction,
    boundary: row.boundaryType ?? 'horizontal', at, features: raw.map(safe), edge, atr,
    entry: edge + sign * atr * hunterDefaults.bufferATR, stop: row.scenario?.invalidation ?? edge - sign * (row.level.high - row.level.low + 0.25 * atr),
    invalidation: (structure?.anchors?.at(-1)?.price ?? price - sign * atr * 0.5) - sign * atr * 0.25,
    screenReady: row.status === 'READY' || row.status === 'PRE_BREAKOUT' || row.status === 'IMMINENT', geometry: row.level }
}

// A minute reports an interval, so trend crosses require the extreme to clear both ends.
// The crossing candle is excluded from follow-through and mixed minute outcomes favor the stop.
export function labelPattern(pattern: Pattern, bars: Bar[]): Example | undefined {
  if (!(pattern.atr > 0) || bars.length !== 60 || bars.some((bar, i) => bar.time !== pattern.at + i * 60)) return
  const sign = pattern.direction === 'LONG' ? 1 : -1, { atr, geometry: zone } = pattern
  let cross: number | null = null, success: number | null = null, falseBreak: number | null = null
  let invalidated: number | null = null, rebound: number | null = null, mfe = 0, mae = 0, confirmed = false
  const outcomes: Outcome[] = []
  for (const [i, bar] of bars.entries()) {
    const minute = i + 1
    const edge = edgeAt(zone, pattern.direction, bar.time + 60)
    const firstEdge = edgeAt(zone, pattern.direction, bar.time)
    const favorable = (sign > 0 ? bar.high : bar.low) * sign - Math.max(edge * sign, firstEdge * sign)
    const adverse = (sign > 0 ? bar.low : bar.high) * sign - Math.min(edge * sign, firstEdge * sign)
    if (cross === null && invalidated === null && bar.time + 60 <= (zone.projection?.until ?? Infinity) && favorable > 0) cross = minute
    if (cross === null && (bar.close - edge) * sign <= -atr) rebound ??= minute
    if (cross === null && ((bar.close - pattern.invalidation) * sign <= 0 || bar.time + 60 > (zone.projection?.until ?? Infinity))) invalidated ??= minute
    if (cross !== null && cross < minute) {
      mfe = Math.max(mfe, favorable / atr); mae = Math.max(mae, -adverse / atr)
      if (success === null && falseBreak === null && adverse < -(zone.high - zone.low)) falseBreak = minute
      if (success === null && falseBreak === null && favorable >= 2 * atr) success = minute
    }
    if (cross !== null && (bar.close - edge) * sign >= hunterDefaults.bufferATR * atr) confirmed = true
    if (horizons.some((h) => h === minute)) outcomes.push({ cross, confirmed, success, falseBreak, invalidated, rebound, mfe, mae,
      closingR: (bar.close - pattern.entry) * sign / atr })
  }
  const followThrough = outcomes.at(-1)!
  const result = followThrough.success !== null ? pattern.screenReady ? 'successful' : 'missed'
    : followThrough.falseBreak !== null ? 'false-breakout' : followThrough.cross !== null ? 'uncertain'
      : followThrough.rebound !== null ? 'rebound' : followThrough.invalidated !== null ? 'invalidated' : 'consolidation'
  return { ...pattern, outcomes, bars, result }
}

export function upperBound(bars: Bar[], time: number) {
  let low = 0, high = bars.length
  while (low < high) { const mid = (low + high) >>> 1; if (bars[mid].time < time) low = mid + 1; else high = mid }
  return low
}

export function* learnPatterns(symbol: string, series: Record<string, Bar[]>, btc: Bar[], eth: Bar[], tickSize?: number,
  extra?: (at: number) => MarketInputs): Generator<Example[], void> {
  const minutes = series['1m'] ?? []
  let weeklyAt = -1, weekly: WeeklyStructure | undefined
  for (const frame of ['5m', '15m']) {
    const base = series[frame] ?? [], step = frameSeconds(frame), seen = new Set<string>()
    for (let end = analysisConfig.minHistory; end <= base.length; end += frame === '5m' ? 3 : 1) {
      const bars = base.slice(Math.max(0, end - analysisConfig.history), end)
      const cutoff = (bars.at(-1)?.time ?? 0) + step, at = cutoff + 60
      const index = upperBound(minutes, at), future = minutes.slice(index, index + 60)
      if (future.length !== 60 || future.at(-1)!.time !== at + 59 * 60) continue
      const closed = minutes.slice(Math.max(0, index - 1440), index), current = closed.at(-1)
      const previous = closed.at(-2)
      if (!current || !previous || current.time + 60 !== at || previous.time + 60 !== cutoff) continue
      const day = closed.length === 1440 && closed[0].time === at - 86400 && closed.every((bar, i) => bar.time === at - (1440 - i) * 60)
      const turnover = day && closed.every((bar) => bar.quoteVolume != null) ? closed.reduce((sum, bar) => sum + bar.quoteVolume!, 0) : null
      const context = ['15m', '1H', '4H', '1D'].filter((tf) => frameSeconds(tf) > step).map((tf) => {
        const data = series[tf] ?? [], to = upperBound(data, cutoff - frameSeconds(tf) + 1)
        return { frame: tf, bars: data.slice(Math.max(0, to - analysisConfig.history), to) }
      })
      if (weeklyAt !== cutoff) {
        weeklyAt = cutoff
        weekly = structureFromSeries(Object.fromEntries(levelFrames.map((tf) => {
          const data = series[tf] ?? [], end = closeAt(cutoff, frameSeconds(tf))
          return [tf, data.slice(upperBound(data, end - structureWindows.historyHours * 3600), upperBound(data, end))]
        })), cutoff, tickSize)
      }
      const report = analyzeMarket({ symbol, frame, bars, now: cutoff * 1000, higherSeries: context, tickSize,
        earlyTracking: true, hunterPolicy: hunterDefaults, weekly, structureWindows }, analysisConfig)
      const bench = (data: Bar[]) => { const to = upperBound(data, at); return data.slice(Math.max(0, to - 65), to) }
      const sample = closed.slice(-61), b = alignedContext(sample, bench(btc)), e = alignedContext(sample, bench(eth))
      const flowBars = closed.slice(-20), volume = flowBars.reduce((sum, bar) => sum + bar.volume, 0)
      const cvd = cvdSeries(flowBars).at(-1)?.cvd
      const market = { turnover, btcCorrelation: b.correlation, btcStrength: b.relativeStrengthPct, ethStrength: e.relativeStrengthPct,
        delta: cvd != null && volume > 0 ? cvd / volume : null, ...extra?.(at) }
      const batch: Example[] = []
      for (const row of [...report.setups].sort((a, b) => Number(b.boundaryType === 'horizontal') - Number(a.boundaryType === 'horizontal'))) {
        const id = episodeId(row), atr = row.price * row.volatilityPct / 100
        if (!isPreBreakout(row) || row.level.geometricCross || row.level.touches < 2
          || !beforeBoundaryCenter(row, current.close, at) || Math.abs(edgeAt(row.level, row.direction, at) - current.close) > 1.5 * atr
          || crossedInBars(row, bars, step) || priorImpulse(row, bars, step)
          || crossedInBars(row, minutes.slice(upperBound(minutes, row.level.createdAt), index), 60)) continue
        if (batch.some((other) => other.direction === row.direction && Math.abs(other.edge - edgeAt(row.level, row.direction, at)) < 0.2 * atr)) continue
        const monitor = new PreBreakoutMonitor()
        const scannerRow = { ...row, checkedAt: cutoff * 1000, quoteVolume: turnover ?? NaN, change: 0, tickSize,
          freshUntil: (cutoff + step) * 1000, takerImbalance: report.takerImbalance }
        const first = { symbol, at: cutoff * 1000, price: previous.close, source: 'replay' as const }
        const second = { symbol, at: at * 1000, price: current.close, source: 'replay' as const }
        monitor.observe(minutePressure(scannerRow, closed, cutoff, structureWindows, analysisConfig), first, undefined, first.at, hunterDefaults, radarDefaults)
        const candidate = minutePressure(scannerRow, closed, at, structureWindows, analysisConfig)
        const observed = monitor.observe(candidate, second, first, second.at, hunterDefaults, radarDefaults)?.observation
        if (!observed || observed.crossedAt !== undefined) continue
        const reasons = observed.nearRejected ?? ['invalid-level' as const]
        const validity = reasons.length ? 'weak' : 'valid'
        const qualityId = `${id}:quality:${validity}`
        if (seen.has(qualityId)) continue
        const pattern = makePattern(candidate, at, current.close, market)
        const item = labelPattern({ ...pattern, id: qualityId, quality: { validity, reasons }, screenReady: isWarning(observed.stage) }, future)
        if (item) { seen.add(qualityId); batch.push({ ...item, context: bars.slice(-32) }) }
      }
      yield batch
    }
  }
}
