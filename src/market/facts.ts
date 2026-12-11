import type { MarketAnalyticsData } from './analytics.ts'
import type { BookView } from './orderBookSync.ts'
import type { Setup } from '../analysis/types.ts'
import { analysisConfig, type AnalysisConfig } from '../analysis/config.ts'
import { scoreFactors } from '../analysis/scoring.ts'
import { clamp } from '../analysis/math.ts'
import { withLevelQuality } from '../analysis/levelQuality.ts'
import { setupQuality } from '../analysis/radar.ts'
import type { DensityTracker } from './orderFlow.ts'
export type LiveFacts = {
  symbol: string;
  analytics?: { availableAt: number; oi: number | null; oiTime: number | null; oiChangePer5m: number | null; oiIntervalMinutes: number | null; cvdImbalance: number | null; relativeStrengthPct: number | null; correlation: number | null; fundingRate: number | null; nextFundingAt: number | null; source: string };
  book?: { availableAt: number; receivedAt: number; rangePct: number; bidNotional: number; askNotional: number; complete: boolean; source: string; spreadPct?: number; stability?: number | null
    mid?: number; visibleRangePct?: number
    densities?: { side: 'bid' | 'ask'; price: number; notional: number; ageMs: number; change: number; matched: number | null; replenished: number | null }[]
    flow?: { imbalance: number | null; tradedUSDT: number; absorption: 'bid' | 'ask' | null; absorptionPrices?: number[] }
  };
}
const captured = new Map<string, LiveFacts>()
function publish(facts: LiveFacts) { const merged = { ...captured.get(facts.symbol), ...facts }; captured.set(facts.symbol, merged); if (captured.size > 100) captured.delete(captured.keys().next().value!); window.dispatchEvent(new CustomEvent<LiveFacts>('breakout-market-facts', { detail: merged })) }
export function capturedFacts() { return [...captured.values()] }
export function publishAnalyticsFacts(data: MarketAnalyticsData) {
  const interval = [5, 15, 30, 60, 240].find((m) => data.oiChangesPct[m] !== null), last = data.cvd.slice(-20), volume = data.bars.slice(-20).reduce((s, b) => s + b.volume, 0)
  const cvdImbalance = last.length >= 20 && last.every((p) => p.delta !== null) && volume > 0 ? last.reduce((s, p) => s + p.delta!, 0) / volume : null
  publish({ symbol: data.symbol, analytics: { availableAt: data.receivedAt, oi: data.oi, oiTime: data.oiTime, oiChangePer5m: interval ? data.oiChangesPct[interval]! * 5 / interval : null, oiIntervalMinutes: interval ?? null, cvdImbalance, relativeStrengthPct: data.context.relativeStrengthPct, correlation: data.context.correlation, fundingRate: data.fundingRate, nextFundingAt: data.nextFundingAt, source: data.cvdSource } })
}
export function clearBookFacts(symbol: string) {
  if (captured.get(symbol)?.book) publish({ symbol, book: undefined })
}
export function publishBookFacts(symbol: string, view: BookView, observation?: ReturnType<DensityTracker['observe']>, tapeLive = false) {
  const rangePct = analysisConfig.model.liveFacts.referenceBandPct, complete = view.ready && view.rangePct >= rangePct
  const low = view.mid * (1 - rangePct / 100), high = view.mid * (1 + rangePct / 100)
  const spreadPct = view.bids.length && view.asks.length ? 100 * (view.asks[0][0] - view.bids[0][0]) / view.mid : undefined
  const flow = tapeLive && observation?.tapeReady ? { imbalance: observation.imbalance, tradedUSDT: observation.buys + observation.sells,
    absorption: observation.absorption?.holdingSide ?? null, absorptionPrices: observation.absorption?.prices } : undefined
  const densities = observation?.densities.map((density) => ({
      side: density.side, price: density.price, notional: density.notional, ageMs: observation.at - density.firstSeen,
      change: density.change * density.price, matched: density.matched === null ? null : density.matched * density.price,
      replenished: density.replenished === null ? null : density.replenished * density.price,
    }))
  publish({ symbol, book: { availableAt: Date.now(), receivedAt: view.receivedAt, rangePct, complete, spreadPct, flow, densities,
    mid: view.mid, visibleRangePct: view.rangePct,
    bidNotional: view.bids.filter(([p]) => p >= low).reduce((s, [p, q]) => s + p * q, 0), askNotional: view.asks.filter(([p]) => p <= high).reduce((s, [p, q]) => s + p * q, 0), source: 'Binance synchronized visible depth; symmetric band; no hidden/RPI orders' } })
}
export function enrichSetup(setup: Setup, facts: LiveFacts | undefined, cfg: AnalysisConfig, cutoff: number): Setup {
  if ((!facts || facts.symbol !== setup.symbol) && !setup.marketFacts) return setup
  const parameters = cfg.model.liveFacts, sign = setup.direction === 'LONG' ? 1 : -1
  const a = facts?.analytics && facts.analytics.availableAt <= cutoff && cutoff - facts.analytics.availableAt <= parameters.analyticsTTL ? facts.analytics : undefined
  const b = facts?.book && facts.book.availableAt <= cutoff && cutoff - facts.book.availableAt <= parameters.bookTTL
    && cutoff - facts.book.receivedAt <= 5000 ? facts.book : undefined
  const values = Object.fromEntries(setup.factors.map((f) => [f.name, f.value]))
  values.marketContext = null; values.flow = null; values.liquidity = null
  if (a?.relativeStrengthPct !== null && a?.relativeStrengthPct !== undefined) values.marketContext = clamp(50 + sign * a.relativeStrengthPct / parameters.relativeStrengthScalePct * 50)
  if (a?.oiChangePer5m !== null && a?.oiChangePer5m !== undefined && a?.cvdImbalance !== null && a?.cvdImbalance !== undefined) values.flow = clamp((.5 + sign * a.cvdImbalance * .5) * parameters.cvdWeight + Math.min(1, Math.max(0, a.oiChangePer5m) / parameters.oiScalePer5m) * parameters.oiWeight)
  if (b?.complete) values.liquidity = clamp(Math.log1p((b.bidNotional + b.askNotional) / parameters.notionalScale) / Math.log(11) * 100)
  const level = setup.level.qualityFactors ? withLevelQuality(setup.level, cfg, { stability: b?.stability ?? null }) : setup.level
  values.level = level.score
  const scored = scoreFactors(values, cfg)
  const wide = b?.spreadPct !== undefined && b.spreadPct > cfg.model.radar.maxSpreadPct
  const riskReasons = (setup.riskReasons ?? []).filter((reason) => reason !== 'wide-spread')
  if (wide) riskReasons.push('wide-spread')
  const rawQuality = setupQuality({ ...setup, levelScore: level.score }, cfg.nearATR)
  const setupScore = Math.max(0, rawQuality - (wide ? 10 : 0))
  return { ...setup, level, levelScore: level.score, riskReasons, setupScore, qualityScore: setupScore, factors: scored.factors, breakoutScore: scored.score, coveragePct: scored.factors.filter((f) => f.value !== null).reduce((s, f) => s + f.weight, 0), marketFacts: a || b ? { symbol: setup.symbol, analytics: a, book: b } : undefined }
}
