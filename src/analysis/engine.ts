import { scoreFactors } from './scoring.ts'
import { scenario } from './context.ts'
import type { Bar } from '../levels.ts'
import type { AnalysisInput, Report, Setup, Zone } from './types.ts'
import { analysisConfig as defaults, frameSeconds, type AnalysisConfig } from './config.ts'
import { atrSeries, clamp, confirmedPivots, relativeVolume, validateBars } from './math.ts'
import { horizontalLevels } from './horizontal.ts'
import { detectCompression, detectConsolidation, detectPatterns, trendLines } from './formations.ts'

export { scoreFactors } from './scoring.ts'

function evaluate(symbol: string, frame: string, bars: Bar[], higherBars: Bar[] | undefined, higherFrame: string | undefined, cfg: AnalysisConfig): Report {
  const report: Report = { symbol, frame, asOf: bars.at(-1)?.time ?? 0, atr: 0, rvol: null, levels: [], trends: [], patterns: [], compression: null, consolidation: null, setups: [], provisional: [], issues: [], bars: bars.length }
  report.issues = validateBars(bars, frameSeconds(frame))
  if (bars.length < cfg.minHistory) report.issues.push('Недостатньо історії')
  if (report.issues.length) return report
  const atr = atrSeries(bars, cfg.atrPeriod), a = atr.at(-1)!, pivots = confirmedPivots(bars, atr, cfg)
  if (a <= 0) { report.issues.push('Нульова волатильність'); return report }
  report.atr = a; report.rvol = relativeVolume(bars)
  report.levels = horizontalLevels(bars, atr, pivots, frame, cfg)
  report.trends = trendLines(bars, atr, pivots, cfg)
  report.patterns = detectPatterns(bars, report.trends, a, cfg)
  report.consolidation = detectConsolidation(bars, atr, frame, cfg)
  let higherLevels: Zone[] | null = null
  // Compare against only HTF candles that were closed at this LTF decision time.
  const decisionTime = report.asOf + frameSeconds(frame)
  if (higherBars && higherFrame) {
    const safe = higherBars.filter((b) => b.time + frameSeconds(higherFrame) <= decisionTime)
    if (safe.length >= cfg.minHistory && !validateBars(safe, frameSeconds(higherFrame)).length) {
      const ha = atrSeries(safe, cfg.atrPeriod)
      higherLevels = horizontalLevels(safe, ha, confirmedPivots(safe, ha, cfg), higherFrame, cfg).filter((z) => z.status !== 'INVALIDATED')
    }
  }
  const price = bars.at(-1)!.close
  for (const zone of report.levels) {
    if (zone.status === 'INVALIDATED' || zone.distanceATR > cfg.nearATR * 3 || zone.score < cfg.minLevelScore || zone.touches < cfg.minTouches) continue
    if (zone.breakTime !== null && decisionTime - zone.breakTime > frameSeconds(frame) * 25) continue
    const compression = detectCompression(bars, atr, pivots, zone, cfg)
    if (compression && (!report.compression || compression.score > report.compression.score)) report.compression = compression
    const confluence = higherLevels === null ? null : higherLevels.some((h) => h.kind === zone.kind && Math.abs(h.price - zone.price) <= a)
    const compressionScore = compression?.score ?? 0
    const { score, factors } = scoreFactors({ level: zone.score, compression: compressionScore, distance: clamp(100 * (1 - zone.distanceATR / (cfg.nearATR * 2))), volume: report.rvol === null ? null : clamp(report.rvol / 2 * 100), volatility: compression ? clamp((1 - compression.atrRatio) * 200) : 0, confluence: confluence === null ? null : confluence ? 100 : 0 }, cfg)
    let status = zone.status
    if (zone.breakTime === null) {
      if (score >= cfg.readyScore && zone.distanceATR <= cfg.nearATR) status = 'READY'
      else if (compressionScore >= cfg.compressionThreshold) status = 'COMPRESSION'
      else if (report.consolidation?.status === 'CONSOLIDATION') status = 'CONSOLIDATION'
    }
    const pattern = report.patterns.find((p) => p.direction === null || p.direction === (zone.originalKind === 'high' ? 'LONG' : 'SHORT'))
    report.setups.push({ id: `${symbol}:${zone.id}`, symbol, frame, price, direction: zone.originalKind === 'high' ? 'LONG' : 'SHORT', formation: pattern?.type ?? (status === 'CONSOLIDATION' ? 'Консолідація' : compressionScore >= cfg.compressionThreshold ? 'Підтиснення' : 'Горизонтальний рівень'), status, level: zone, levelScore: zone.score, compressionScore, consolidationScore: report.consolidation?.score ?? 0, breakoutScore: score, factors, rvol: report.rvol, volatilityPct: a / price * 100, confirmed: true, signalTime: zone.breakTime ?? decisionTime, updatedAt: decisionTime, confluence })
  }
  // Trend candidates remain explicitly preliminary until the horizontal lifecycle
  // can confirm a close beyond their moving boundary.
  for (const trend of report.trends) {
    const distanceATR = Math.abs(price - trend.endPrice) / a
    if (distanceATR > cfg.nearATR || trend.touches < cfg.minTouches) continue
    const kind = trend.kind, direction = kind === 'high' ? 'LONG' : 'SHORT'
    const crossed = (kind === 'high' ? price - trend.endPrice : trend.endPrice - price) > a * cfg.breakATR
    const zone: Zone = { id: `${frame}:trend:${trend.id}`, price: trend.endPrice, low: trend.endPrice - a * cfg.zoneATR, high: trend.endPrice + a * cfg.zoneATR, kind, originalKind: kind, createdAt: trend.availableAt ?? trend.from, anchorTime: trend.from, lastTouch: trend.to, touches: trend.touches, reactions: trend.touches, volumeRatio: report.rvol ?? 0, score: trend.score, status: crossed ? 'BREAKOUT' : 'APPROACHING', roleReversed: false, breakTime: crossed ? decisionTime : null, confirmedAt: null, distancePct: Math.abs(price - trend.endPrice) / price * 100, distanceATR, frame }
    const sign = kind === 'high' ? 1 : -1
    const boundary = (index: number) => trend.endPrice - trend.slope * (bars.length - 1 - index)
    let firstBreak = -1, closes = 0, confirmedIndex = -1
    for (let i = Math.max(1, bars.length - 12); i < bars.length; i++) {
      if (bars[i].time + frameSeconds(frame) < zone.createdAt) continue
      const distance = sign * (bars[i].close - boundary(i))
      if (distance > a * (cfg.breakATR + cfg.zoneATR)) {
        if (firstBreak < 0) firstBreak = i
        closes++
        if (closes >= cfg.confirmCloses && (relativeVolume(bars.slice(0, i + 1)) ?? -1) >= cfg.confirmRVOL && confirmedIndex < 0) confirmedIndex = i
      } else closes = 0
    }
    if (firstBreak >= 0) {
      zone.breakTime = bars[firstBreak].time + frameSeconds(frame)
      const inside = sign * (price - trend.endPrice) < -a * cfg.zoneATR
      zone.status = inside ? 'FALSE_BREAKOUT' : confirmedIndex >= 0 ? 'CONFIRMED' : 'BREAKOUT'
      if (confirmedIndex >= 0 && !inside) {
        zone.confirmedAt = bars[confirmedIndex].time + frameSeconds(frame)
        zone.roleReversed = true; zone.kind = kind === 'high' ? 'low' : 'high'
        const last = bars.at(-1)!
        if (confirmedIndex < bars.length - 1 && last.low <= zone.high && last.high >= zone.low) zone.status = 'RETEST'
      }
    }
    const trendCompression = detectCompression(bars, atr, pivots, zone, cfg)
    const scored = scoreFactors({ level: trend.score, compression: trendCompression?.score ?? 0, distance: clamp(100 * (1 - distanceATR / cfg.nearATR)), volume: report.rvol === null ? null : clamp(report.rvol * 50), volatility: trendCompression ? clamp((1 - trendCompression.atrRatio) * 200) : 0, confluence: null }, cfg)
    const pattern = report.patterns.find((p) => p.direction === null || p.direction === direction)
    report.setups.push({ id: `${symbol}:${zone.id}`, symbol, frame, price, direction, formation: pattern?.type ?? 'Похилий рівень', status: zone.status, level: zone, levelScore: zone.score, compressionScore: trendCompression?.score ?? 0, consolidationScore: report.consolidation?.score ?? 0, breakoutScore: scored.score, factors: scored.factors, rvol: report.rvol, volatilityPct: a / price * 100, confirmed: true, signalTime: zone.breakTime ?? decisionTime, updatedAt: decisionTime, confluence: null })
  }
  report.setups = report.setups.map((setup) => {
    const context = scenario(setup, report.levels)
    const values = Object.fromEntries(setup.factors.map((f) => [f.name, f.value]))
    values.freeSpace = context.freeSpaceATR === null ? null : clamp(context.freeSpaceATR / 4 * 100)
    const scored = scoreFactors(values, cfg)
    const core = setup.factors.filter((f) => ['level', 'compression', 'distance', 'volume', 'volatility', 'confluence'].includes(f.name))
    const qualityScore = Math.round(core.reduce((s, f) => s + (f.value ?? 0) * f.weight, 0) / (core.reduce((s, f) => s + f.weight, 0) || 1))
    return { ...setup, factors: scored.factors, breakoutScore: scored.score, qualityScore, coveragePct: scored.factors.filter((f) => f.value !== null).reduce((s, f) => s + f.weight, 0), confirmationScore: setup.status === 'CONFIRMED' ? 100 : setup.status === 'RETEST' ? 90 : setup.status === 'BREAKOUT' ? 60 : 0, scenario: context }
  })
  report.setups.sort((x, y) => y.breakoutScore - x.breakoutScore)
  return report
}

export function analyzeMarket(input: AnalysisInput, cfg: AnalysisConfig = defaults): Report {
  const now = input.now ?? Date.now(), seconds = frameSeconds(input.frame)
  const closed = input.bars.filter((b) => (b.time + seconds) * 1000 <= now)
  const report = evaluate(input.symbol, input.frame, closed, input.higherBars, input.higherFrame, cfg)
  return annotateProvisional(report, input.bars, now, cfg)
}

export function annotateProvisional(report: Report, bars: Bar[], now: number, cfg: AnalysisConfig = defaults): Report {
  const seconds = frameSeconds(report.frame)
  const forming = bars.find((b) => b.time <= now / 1000 && (b.time + seconds) * 1000 > now)
  report = { ...report, provisional: [] }
  if (forming && validateBars([forming], seconds).length) return { ...report, issues: [...report.issues, 'Некоректна незакрита свічка'] }
  if (forming && !report.issues.length) {
    // Never rebuild pivots/levels from an unfinished candle. Only annotate its
    // live price against the last closed snapshot; closed signals stay unchanged.
    report.provisional = report.setups.map((s) => {
      const beyond = (s.level.originalKind === 'high' ? forming.close - s.level.high : s.level.low - forming.close) > report.atr * cfg.breakATR
      return { ...s, price: forming.close, confirmed: false, status: beyond ? 'BREAKOUT' as const : s.status, updatedAt: now / 1000, level: { ...s.level, distancePct: Math.abs(forming.close - s.level.price) / forming.close * 100, distanceATR: Math.abs(forming.close - s.level.price) / report.atr } }
    })
  }
  return report
}

// Prefix replay is intentionally slower and isolated from live updates. Every
// decision receives only candles available at that timestamp, including HTF data.
export function replaySignals(input: AnalysisInput, cfg: AnalysisConfig = defaults) {
  const events: Setup[] = [], previous = new Map<string, string>(), lastRows = new Map<string, Setup>()
  for (let i = cfg.minHistory; i <= input.bars.length; i++) {
    const bars = input.bars.slice(0, i), now = (bars.at(-1)!.time + frameSeconds(input.frame)) * 1000
    const report = analyzeMarket({ ...input, bars, now }, cfg)
    const current = new Set(report.setups.map((s) => s.id))
    for (const setup of report.setups) {
      lastRows.set(setup.id, setup)
      if (previous.get(setup.id) !== setup.status) { events.push(setup); previous.set(setup.id, setup.status) }
    }
    for (const id of previous.keys()) if (!current.has(id) && !report.issues.length) { const last = lastRows.get(id); if (last) events.push({ ...last, status: 'INVALIDATED', updatedAt: now / 1000 }); previous.delete(id); lastRows.delete(id) }
  }
  return events
}
