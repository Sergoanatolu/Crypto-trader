import { withLevelQuality } from './levelQuality.ts'
import { earlyStatuses, setupQuality } from './radar.ts'
import { scoreFactors } from './scoring.ts'
import { scenario } from './context.ts'
import type { Bar } from '../levels.ts'
import type { AnalysisInput, Report, Setup, Zone } from './types.ts'
import { analysisConfig as defaults, frameSeconds, type AnalysisConfig } from './config.ts'
import { atrSeries, clamp, confirmedPivots, relativeVolume, validateBars } from './math.ts'
import { horizontalLevels } from './horizontal.ts'
import { detectCompression, detectConsolidation, detectPatterns, trendLines } from './formations.ts'

export { scoreFactors } from './scoring.ts'

const htfCache = new WeakMap<Bar[], {
  config: AnalysisConfig; frame: string; tickSize: number; end: number; levels: Zone[] | null
}>()

function closedHigherLevels(bars: Bar[], frame: string, decisionTime: number, cfg: AnalysisConfig, tickSize: number) {
  const seconds = frameSeconds(frame)
  let end = bars.length
  while (end > 0 && bars[end - 1].time + seconds > decisionTime) end--
  const cached = htfCache.get(bars)
  if (cached?.config === cfg && cached.frame === frame && cached.tickSize === tickSize && cached.end === end) return cached.levels
  const safe = bars.slice(0, end)
  let levels: Zone[] | null = null
  if (safe.length >= cfg.minHistory && !validateBars(safe, seconds).length) {
    const atr = atrSeries(safe, cfg.atrPeriod)
    levels = horizontalLevels(safe, atr, confirmedPivots(safe, atr, cfg), frame, cfg, tickSize)
      .filter((zone) => zone.status !== 'INVALIDATED')
  }
  htfCache.set(bars, { config: cfg, frame, tickSize, end, levels })
  return levels
}

function evaluate(symbol: string, frame: string, bars: Bar[], higherBars: Bar[] | undefined, higherFrame: string | undefined, cfg: AnalysisConfig, tickSize = 0): Report {
  const report: Report = { symbol, frame, asOf: bars.at(-1)?.time ?? 0, atr: 0, rvol: null, levels: [], trends: [], patterns: [], compression: null, consolidation: null, setups: [], provisional: [], issues: [], bars: bars.length }
  report.issues = validateBars(bars, frameSeconds(frame))
  if (bars.length < cfg.minHistory) report.issues.push('Недостатньо історії')
  if (report.issues.length) return report
  const atr = atrSeries(bars, cfg.atrPeriod), a = atr.at(-1)!, pivots = confirmedPivots(bars, atr, cfg)
  if (a <= 0) { report.issues.push('Нульова волатильність'); return report }
  report.atr = a; report.rvol = relativeVolume(bars)
  report.levels = horizontalLevels(bars, atr, pivots, frame, cfg, tickSize)
  report.trends = trendLines(bars, atr, pivots, cfg)
  report.patterns = detectPatterns(bars, report.trends, a, cfg)
  report.consolidation = detectConsolidation(bars, atr, frame, cfg)
  // Compare against only HTF candles that were closed at this LTF decision time.
  const decisionTime = report.asOf + frameSeconds(frame)
  const higherLevels = higherBars && higherFrame ? closedHigherLevels(higherBars, higherFrame, decisionTime, cfg, tickSize) : null
  const price = bars.at(-1)!.close
  const higherMatch = (zone: Zone) => higherLevels === null ? null : higherLevels.some((h) => h.kind === zone.originalKind && Math.max(h.low, zone.low - a * 0.5) <= Math.min(h.high, zone.high + a * 0.5))
  const impulse = (zone: Zone) => {
    const index = zone.breakTime === null ? -1 : bars.findIndex((b) => b.time + frameSeconds(frame) === zone.breakTime)
    if (index < 0) return false
    const bar = bars[index], sign = zone.originalKind === 'high' ? 1 : -1
    return sign * (bar.close - bar.open) >= atr[index] * cfg.model.radar.impulseBodyATR
      && (relativeVolume(bars.slice(Math.max(0, index - 20), index + 1)) ?? 0) >= cfg.model.radar.impulseRVOL
  }
  const compressionFor = (zone: Zone) => {
    if (zone.breakTime === null) return detectCompression(bars, atr, pivots, zone, cfg)
    const end = bars.findIndex((bar) => bar.time + frameSeconds(frame) >= zone.breakTime!)
    if (end < cfg.compressionWindow) return null
    const prior = bars[end - 1].close
    return detectCompression(bars.slice(0, end), atr.slice(0, end), pivots.filter((p) => p.confirmedAt < end), {
      ...zone, breakTime: null, kind: zone.originalKind,
      touches: zone.touchTimes?.filter((t) => t < bars[end].time).length ?? zone.touches,
      distanceATR: Math.abs(prior - zone.price) / atr[end - 1],
    }, cfg)
  }
  report.levels = report.levels.map((zone) => {
    const match = higherMatch(zone)
    return withLevelQuality(zone, cfg, { higherFrame: match === null ? null : match ? 100 : 0 })
  })
  for (const zone of report.levels) {
    if (zone.status === 'INVALIDATED' || zone.distanceATR > cfg.model.radar.watchATR || zone.touches < cfg.minTouches) continue
    if (zone.breakTime !== null && decisionTime - zone.breakTime > frameSeconds(frame) * 25) continue
    const compression = compressionFor(zone)
    if (zone.breakTime === null && compression && (!report.compression || compression.score > report.compression.score)) report.compression = compression
    const confluence = higherMatch(zone)
    const range = report.consolidation
    const rangeMatch = range && Math.abs(zone.price - (zone.originalKind === 'high' ? range.high : range.low)) <= a * cfg.zoneATR * 2
    const compressionScore = compression?.score ?? 0
    const { score, factors } = scoreFactors({ level: zone.score, compression: compressionScore, distance: clamp(100 * (1 - zone.distanceATR / (cfg.nearATR * 2))), volume: report.rvol === null ? null : clamp(report.rvol / 2 * 100), volatility: compression ? clamp((1 - compression.atrRatio) * 200) : 0, confluence: confluence === null ? null : confluence ? 100 : 0 }, cfg)
    let status = zone.status
    if (zone.breakTime === null) {
      if (compressionScore >= cfg.compressionThreshold) status = 'COMPRESSION'
      else if (rangeMatch && range.status === 'CONSOLIDATION') status = 'CONSOLIDATION'
      else if (compressionScore > 0 && zone.distanceATR <= cfg.nearATR) status = 'FORMING'
    }
    const pattern = report.patterns.find((p) => p.direction === null || p.direction === (zone.originalKind === 'high' ? 'LONG' : 'SHORT'))
    const strategy = status === 'FALSE_BREAKOUT' ? 'failed' : status === 'RETEST' ? 'retest'
      : compressionScore >= cfg.compressionThreshold ? 'compression' : rangeMatch ? 'range' : impulse(zone) ? 'impulse' : 'level'
    report.setups.push({ strategy, structure: compression, id: `${symbol}:${zone.id}`, symbol, frame, price, direction: zone.originalKind === 'high' ? 'LONG' : 'SHORT', formation: pattern?.type ?? (status === 'CONSOLIDATION' ? 'Консолідація' : compressionScore >= cfg.compressionThreshold ? 'Підтиснення' : 'Горизонтальний рівень'), status, level: zone, levelScore: zone.score, compressionScore, consolidationScore: rangeMatch ? range.score : 0, breakoutScore: score, factors, rvol: report.rvol, volatilityPct: a / price * 100, confirmed: true, signalTime: zone.breakTime ?? decisionTime, updatedAt: decisionTime, confluence })
  }
  // Trend candidates remain explicitly preliminary until the horizontal lifecycle
  // can confirm a close beyond their moving boundary.
  for (const trend of report.trends) {
    const distanceATR = Math.abs(price - trend.endPrice) / a
    if (distanceATR > cfg.nearATR || trend.touches < cfg.minTouches) continue
    const kind = trend.kind, direction = kind === 'high' ? 'LONG' : 'SHORT'
    let zone: Zone = { id: `${frame}:trend:${trend.id}`, price: trend.endPrice, low: trend.endPrice - a * cfg.zoneATR, high: trend.endPrice + a * cfg.zoneATR, kind, originalKind: kind, createdAt: trend.availableAt ?? trend.from, anchorTime: trend.from, lastTouch: trend.to, touches: trend.touches, reactions: trend.touches, volumeRatio: report.rvol ?? 0, score: trend.score, status: 'APPROACHING', roleReversed: false, breakTime: null, confirmedAt: null, distancePct: Math.abs(price - trend.endPrice) / price * 100, distanceATR, frame }
    const sign = kind === 'high' ? 1 : -1
    const boundary = (index: number) => trend.endPrice - trend.slope * (bars.length - 1 - index)
    let firstBreak = -1, closes = 0, confirmedIndex = -1
    for (let i = Math.max(1, bars.length - 12); i < bars.length; i++) {
      if (bars[i].time + frameSeconds(frame) < zone.createdAt) continue
      const distance = sign * (bars[i].close - boundary(i))
      if (distance > atr[i] * (cfg.breakATR + cfg.zoneATR)) {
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
        const last = bars.at(-1)!
        if (confirmedIndex < bars.length - 1 && last.low <= zone.high && last.high >= zone.low) {
          zone.status = 'RETEST'
          if (sign * (price - trend.endPrice) > a * (cfg.zoneATR + cfg.breakATR)) {
            zone.roleReversed = true
            zone.kind = kind === 'high' ? 'low' : 'high'
          }
        }
      }
    }
    const htf = higherMatch(zone)
    zone = withLevelQuality(zone, cfg, {
      touches: (1 - Math.exp(-trend.touches / cfg.model.levelQuality.touchScale)) * 100,
      higherFrame: htf === null ? null : htf ? 100 : 0,
      geometry: trend.geometry ?? null,
      recency: Math.max(0, 1 - (trend.ageBars ?? 0) / cfg.model.trendQuality.maxAge) * 100,
      duration: Math.min(100, (trend.to - trend.from) / frameSeconds(frame) / cfg.model.levelQuality.durationBars * 100),
    })
    const trendCompression = detectCompression(bars, atr, pivots, zone, cfg)
    if (trendCompression && trendCompression.score >= cfg.compressionThreshold) zone.status = 'COMPRESSION'
    const scored = scoreFactors({ level: zone.score, compression: trendCompression?.score ?? 0, distance: clamp(100 * (1 - distanceATR / cfg.nearATR)), volume: report.rvol === null ? null : clamp(report.rvol * 50), volatility: trendCompression ? clamp((1 - trendCompression.atrRatio) * 200) : 0, confluence: htf === null ? null : htf ? 100 : 0 }, cfg)
    const pattern = report.patterns.find((p) => p.direction === null || p.direction === direction)
    report.setups.push({ strategy: zone.status === 'FALSE_BREAKOUT' ? 'failed' : zone.status === 'RETEST' ? 'retest' : 'trend', structure: trendCompression, id: `${symbol}:${zone.id}`, symbol, frame, price, direction, formation: pattern?.type ?? 'Похилий рівень', status: zone.status, level: zone, levelScore: zone.score, compressionScore: trendCompression?.score ?? 0, consolidationScore: 0, breakoutScore: scored.score, factors: scored.factors, rvol: report.rvol, volatilityPct: a / price * 100, confirmed: true, signalTime: zone.breakTime ?? decisionTime, updatedAt: decisionTime, confluence: htf })
  }
  report.setups = report.setups.map((setup) => {
    const context = scenario(setup, report.levels, undefined, cfg.breakATR)
    const values = Object.fromEntries(setup.factors.map((f) => [f.name, f.value]))
    values.freeSpace = context.freeSpaceATR === null ? null : clamp(context.freeSpaceATR / 4 * 100)
    const scored = scoreFactors(values, cfg)
    const setupScore = setupQuality({ ...setup, scenario: context }, cfg.nearATR)
    const riskReasons: string[] = []
    if (setup.levelScore < cfg.minLevelScore) riskReasons.push('level-quality')
    if (setup.level.distanceATR > cfg.nearATR && earlyStatuses.has(setup.status)) riskReasons.push('out-of-range')
    if (context.freeSpaceATR === null) riskReasons.push('space-unavailable')
    else if (context.freeSpaceATR < 1) riskReasons.push('limited-space')
    if (setup.confluence === false) riskReasons.push('no-htf-match')
    if (!earlyStatuses.has(setup.status) && setup.level.distanceATR > cfg.model.radar.maxChaseATR) riskReasons.push('extended-breakout')
    const structured = setup.strategy === 'compression' || setup.strategy === 'range'
      || setup.strategy === 'trend' && setup.compressionScore >= cfg.compressionThreshold
    if (!structured && earlyStatuses.has(setup.status)) riskReasons.push('no-structure')
    const ready = earlyStatuses.has(setup.status) && structured && setupScore >= cfg.readyScore
      && setup.levelScore >= cfg.minLevelScore && setup.level.distanceATR <= cfg.nearATR
      && (context.freeSpaceATR === null || context.freeSpaceATR >= 1)
    return {
      ...setup, status: ready ? 'READY' as const : setup.status, setupScore, riskReasons,
      factors: scored.factors, breakoutScore: scored.score, qualityScore: setupScore,
      coveragePct: scored.factors.filter((f) => f.value !== null).reduce((sum, f) => sum + f.weight, 0),
      confirmationScore: setup.status === 'FALSE_BREAKOUT' ? 0 : setup.level.confirmedAt !== null ? 100 : setup.status === 'BREAKOUT' ? 50 : 0,
      scenario: context,
    }
  })
  report.setups.sort((x, y) => y.breakoutScore - x.breakoutScore)
  return report
}

export function analyzeMarket(input: AnalysisInput, cfg: AnalysisConfig = defaults): Report {
  const now = input.now ?? Date.now(), seconds = frameSeconds(input.frame)
  const closed = input.bars.filter((b) => (b.time + seconds) * 1000 <= now)
  const report = evaluate(input.symbol, input.frame, closed, input.higherBars, input.higherFrame, cfg, input.tickSize)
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
  const events: Setup[] = [], previous = new Map<string, string>(), lastRows = new Map<string, Setup>(), firstSeen = new Map<string, number>()
  for (let i = cfg.minHistory; i <= input.bars.length; i++) {
    const bars = input.bars.slice(Math.max(0, i - cfg.history), i), now = (bars.at(-1)!.time + frameSeconds(input.frame)) * 1000
    const report = analyzeMarket({ ...input, bars, now }, cfg)
    const current = new Set(report.setups.map((s) => s.id))
    for (const setup of report.setups) {
      setup.firstDetectedAt = firstSeen.get(setup.id) ?? setup.updatedAt
      firstSeen.set(setup.id, setup.firstDetectedAt)
      lastRows.set(setup.id, setup)
      if (previous.get(setup.id) !== setup.status) { events.push(setup); previous.set(setup.id, setup.status) }
    }
    for (const id of previous.keys()) if (!current.has(id) && !report.issues.length) { const last = lastRows.get(id); if (last) events.push({ ...last, status: 'INVALIDATED', updatedAt: now / 1000 }); previous.delete(id); lastRows.delete(id) }
  }
  return events
}
