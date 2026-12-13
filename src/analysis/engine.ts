import { withLevelQuality } from './levelQuality.ts'
import { boundaryNames, crossedBoundary, distanceToBoundary, edgeAt, grade, hunterDefaults, isPreBreakout, readyReasons, type BoundaryType } from './hunter.ts'
import { rangeBoundaries, trackBoundary } from './boundaries.ts'
import { scoreFactors } from './scoring.ts'
import { scenario } from './context.ts'
import type { Bar } from '../levels.ts'
import type { AnalysisInput, Report, Setup, Zone } from './types.ts'
import { analysisConfig as defaults, frameSeconds, type AnalysisConfig } from './config.ts'
import { atrSeries, clamp, confirmedPivots, mean, relativeVolume, validateBars } from './math.ts'
import { horizontalLevels } from './horizontal.ts'
import { compressionContext, detectCompression, detectConsolidation, trendLines } from './formations.ts'
import { priceDrivesTrendCross } from './breakoutEvidence.ts'
import { detectorConfig, detectTouches, touchATRSeries } from './touches.ts'
import { testedLevel, weeklyContacts } from './weeklyTests.ts'
import { structureFromFive, structureWindows } from './weeklyStructure.ts'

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
  const safe = bars.slice(Math.max(0, end - cfg.history), end)
  let levels: Zone[] | null = null
  if (safe.length >= cfg.minHistory && !validateBars(safe, seconds).length) {
    const atr = atrSeries(safe, cfg.atrPeriod)
    levels = horizontalLevels(safe, atr, confirmedPivots(safe, atr, cfg), frame, cfg, tickSize, 0, touchATRSeries(safe, cfg.touchATRPeriod))
      .filter((zone) => zone.status !== 'INVALIDATED')
  }
  htfCache.set(bars, { config: cfg, frame, tickSize, end, levels })
  return levels
}

function evaluate(input: AnalysisInput, bars: Bar[], cfg: AnalysisConfig): Report {
  const { symbol, frame, tickSize = 0, tickBuffer = 0 } = input
  const step = frameSeconds(frame)
  const report: Report = { symbol, frame, asOf: bars.at(-1)?.time ?? 0, atr: 0, rvol: null, levels: [], trends: [], patterns: [], compression: null, consolidation: null, setups: [], provisional: [], issues: [], bars: bars.length }
  report.issues = validateBars(bars, step)
  if (bars.length < cfg.minHistory) report.issues.push('Insufficient closed OHLCV')
  if (report.issues.length) return report
  const atr = atrSeries(bars, cfg.atrPeriod), a = atr.at(-1)!, pivots = confirmedPivots(bars, atr, cfg)
  const contactAtr = touchATRSeries(bars, cfg.touchATRPeriod)
  if (a <= 0) { report.issues.push('ATR unavailable'); return report }
  const decision = report.asOf + step, price = bars.at(-1)!.close
  report.atr = a
  report.rvol = relativeVolume(bars)
  if (input.earlyTracking) {
    const recent = bars.slice(-3)
    const volume = recent.reduce((sum, bar) => sum + bar.volume, 0)
    if (volume > 0 && recent.every((bar) => bar.takerBuyVolume != null && bar.takerBuyVolume >= 0 && bar.takerBuyVolume <= bar.volume)) {
      report.takerImbalance = 2 * recent.reduce((sum, bar) => sum + bar.takerBuyVolume!, 0) / volume - 1
    }
  }
  const series = input.higherSeries ?? (input.higherBars && input.higherFrame ? [{ frame: input.higherFrame, bars: input.higherBars }] : [])
  const higher = series.flatMap((source) => {
    if (frameSeconds(source.frame) <= step) return []
    const levels = closedHigherLevels(source.bars, source.frame, decision, cfg, tickSize)
    return levels ? [{ frame: source.frame, levels }] : []
  })
  const matching = (zone: Zone) => higher.filter(({ levels }) => levels.some((item) =>
    item.originalKind === zone.originalKind && item.breakTime === null && item.touches >= 2
    && Math.max(item.low, zone.low - a * 0.5) <= Math.min(item.high, zone.high + a * 0.5)))
    .map((item) => item.frame)
  const attachHTF = (zone: Zone) => withLevelQuality(zone, cfg, { higherFrame: !higher.length ? null : matching(zone).length ? 100 : 0 })
  const windows = input.structureWindows ?? (input.weekly || input.earlyTracking ? structureWindows : undefined)
  const supplied = input.weekly && input.weekly.at <= decision && decision - input.weekly.at <= 1800 ? input.weekly : undefined
  const weekly = supplied ?? (frame === '5m' && windows && bars.length >= windows.historyHours * 12
    ? structureFromFive(bars, decision, tickSize, cfg, windows.historyHours) : undefined)
  const fullFive = frame === '5m' && weekly && weekly.fiveMinuteCount === weekly.hours * 12 && weekly.at === decision && windows
  const horizontals = fullFive ? weekly.levels.filter((zone) => zone.frame === frame)
    : horizontalLevels(bars, atr, pivots, frame, cfg, tickSize, tickBuffer, contactAtr)
  report.levels = horizontals.map(attachHTF)
  report.trends = trendLines(bars, atr, pivots, cfg, input.earlyTracking ? decision - step * cfg.model.radar.projectionBars : undefined, tickSize, contactAtr)
  report.consolidation = detectConsolidation(bars, atr, frame, cfg, tickSize, contactAtr)
  const policy = input.hunterPolicy ?? hunterDefaults
  const boundaries: [Zone, BoundaryType, number?][] = report.levels.map((zone) => [zone, 'horizontal'])
  const compressionCfg = windows && weekly ? { ...cfg, compressionWindow: Math.max(cfg.pivotRadius * 2 + 1,
    Math.ceil(Math.min(windows.setupHours * 60, windows.pressureMinutes) * 60 / step)) } : cfg
  const preparationCfg = windows && weekly ? { ...cfg, compressionWindow: Math.min(bars.length,
    Math.max(compressionCfg.compressionWindow, Math.ceil(windows.setupHours * 3600 / step))) } : cfg
  const compressionInputs = compressionContext(bars, atr, pivots, preparationCfg)
  const pressureInputs = preparationCfg === cfg ? compressionInputs : compressionContext(bars, atr, pivots, compressionCfg)
  const seen = { high: bars.reduce((value, bar) => Math.max(value, bar.high), weekly?.high ?? -Infinity),
    low: bars.reduce((value, bar) => Math.min(value, bar.low), weekly?.low ?? Infinity) }
  if (weekly && windows && step <= 900) {
    for (const zone of weekly.levels) {
      if (zone.projection || zone.breakTime !== null || fullFive && zone.frame === frame
        || !testedLevel(zone, decision, weekly.hours, cfg, policy.minTouches, policy.minHistoryBars)) continue
      const repeated = boundaries.findIndex(([other]) => other.originalKind === zone.originalKind && other.breakTime === null
        && Math.abs(other.price - zone.price) <= Math.min(other.high - other.low, zone.high - zone.low) / 2)
      if (repeated >= 0) {
        const other = boundaries[repeated][0]
        if (testedLevel(other, decision, weekly.hours, cfg, policy.minTouches, policy.minHistoryBars)
          && other.touches >= zone.touches && other.score >= zone.score) continue
        boundaries.splice(repeated, 1)
      }
      const tracked = weekly.at === decision && frame === zone.frame ? zone
        : trackBoundary(zone, bars, atr, cfg, tickSize * tickBuffer, frame)
      boundaries.push([tracked, zone.formationOrigin === 'range' ? 'range' : 'horizontal'])
    }
  }
  if (input.earlyTracking) report.modelRejections = []
  const rejectModel = (id: string, reason: NonNullable<Report['modelRejections']>[number]['reason'], levelValid = false) => {
    report.modelRejections?.push({ id: `model:${symbol}:${id}`, reason, levelValid })
  }
  const add = (zone: Zone, boundaryType: BoundaryType, rangeScore = 0) => {
    const edge = edgeAt(zone, zone.originalKind === 'high' ? 'LONG' : 'SHORT', decision)
    const contacts = weekly && windows ? weeklyContacts(zone, decision, weekly.hours)
      : zone.touchHistory?.valid.filter((touch) => touch.confirmedAt <= decision) ?? []
    const freshContacts = contacts.filter((touch) => decision - touch.at <= (windows && weekly ? windows.freshnessHours * 3600 : cfg.compressionWindow * step)).length
    const geometryValid = contacts.length > 0 && mean(contacts.map((touch) => touch.deviation)) <= cfg.touchGeometry
    zone = { ...zone, evidence: { validContacts: contacts.length, freshContacts, widthATR: (zone.high - zone.low) / a, geometryValid },
      distancePct: Math.abs(price - edge) / price * 100, distanceATR: Math.abs(price - edge) / a }
    if (zone.status === 'INVALIDATED') { rejectModel(zone.id, 'invalid-level'); return }
    if (zone.swept) { rejectModel(zone.id, 'already-crossed'); return }
    if (zone.touches < cfg.minTouches) { rejectModel(zone.id, 'touches'); return }
    if (!geometryValid) { rejectModel(zone.id, 'touch-geometry'); return }
    if (weekly && windows) {
      if (contacts.length < policy.minTouches) { rejectModel(zone.id, 'contact-history'); return }
      if (zone.breakTime === null && decision - zone.lastTouch > windows.mediumHours * 3600
        && zone.distanceATR > cfg.nearATR) { rejectModel(zone.id, 'stale-contacts'); return }
      if (!testedLevel(zone, decision, weekly.hours, cfg, policy.minTouches, policy.minHistoryBars)) {
        rejectModel(zone.id, 'level-history'); return
      }
    }
    if (zone.breakTime !== null && decision - zone.breakTime > step * cfg.model.lifecycle.activeBars) { rejectModel(zone.id, 'already-crossed', true); return }
    // The list of tested levels has a wider horizon than the quote radar.
    // Keep a valid weekly level visible when more than 4% away. Its live
    // distance and preparation still have to pass the regular radar gates.
    const watchLevel = input.includeLevels && input.earlyTracking && weekly && boundaryType === 'horizontal' && zone.breakTime === null
    if (!watchLevel && zone.distanceATR > cfg.model.radar.watchATR && (!input.earlyTracking || zone.breakTime !== null || zone.distancePct > 4)) {
      rejectModel(zone.id, zone.breakTime !== null ? 'already-crossed' : 'out-of-range', true); return
    }
    let compressionZone = zone
    if (zone.breakTime === null && weekly && windows && frameSeconds(zone.frame) > step && !zone.projection) {
      const start = Math.max(0, bars.length - preparationCfg.compressionWindow)
      const local = detectTouches(bars, contactAtr, start, {
        kind: zone.originalKind, width: (zone.high - zone.low) / 2, center: () => zone.price, knownAt: zone.createdAt,
      }, detectorConfig(cfg), tickSize, step)
      compressionZone = { ...zone, touchHistory: local, touchTimes: local.valid.map(({ at }) => at) }
    }
    const prepared = zone.breakTime === null ? detectCompression(bars, atr, pivots, compressionZone, preparationCfg, compressionInputs) : null
    const pressure = prepared && pressureInputs !== compressionInputs ? detectCompression(bars, atr, pivots, compressionZone, compressionCfg, pressureInputs) : null
    const compression = pressure?.evidence && prepared?.evidence && pressure.evidence.pullbacks.length >= 2 ? pressure : prepared
    if (compression && (!report.compression || compression.score > report.compression.score)) report.compression = compression
    const visibleFrames = (weekly?.visibleFrames?.[zone.id] ?? []).filter((tf) => policy.higherFrames.includes(tf))
    const htf = [...new Set([...visibleFrames, ...matching(zone)])]
    const direction = zone.originalKind === 'high' ? 'LONG' : 'SHORT'
    let nextLevelPct: number | undefined
    if (weekly && boundaryType === 'horizontal') {
      for (const other of weekly.levels) {
        if (other.formationOrigin || other.originalKind !== zone.originalKind || other.breakTime !== null
          || (other.low <= zone.high && other.high >= zone.low)
          || !testedLevel(other, decision, weekly.hours, cfg, Math.max(3, policy.minTouches), policy.minHistoryBars)) continue
        const gap = Math.abs(other.price - zone.price) * 100 / zone.price
        nextLevelPct = Math.min(nextLevelPct ?? Infinity, gap)
      }
    }
    const confluence = htf.length ? true : higher.length ? false : null
    const compressionScore = compression?.score ?? 0
    const scored = scoreFactors({ level: zone.score, compression: compressionScore, distance: clamp(100 * (1 - zone.distanceATR / (cfg.nearATR * 2))), volume: report.rvol === null ? null : clamp(report.rvol * 50), confluence: confluence === null ? null : confluence ? 100 : 0 }, cfg)
    const eventAt = zone.status === 'RETEST' ? zone.retestAt ?? decision
      : zone.status === 'CONFIRMED' ? zone.confirmedAt ?? decision : zone.status === 'BREAKOUT' ? zone.breakTime ?? decision : decision
    const setup: Setup = {
      id: `${symbol}:${zone.id}`, symbol, frame, price, boundaryType, formation: boundaryNames[boundaryType],
      direction, status: zone.status, level: zone,
      strategy: boundaryType === 'horizontal' ? 'level' : boundaryType, structure: compression,
      levelScore: zone.score, compressionScore, consolidationScore: rangeScore, breakoutScore: scored.score,
      factors: scored.factors, coveragePct: scored.factors.filter((factor) => factor.value !== null).reduce((sum, factor) => sum + factor.weight, 0),
      rvol: report.rvol, volatilityPct: a / price * 100, relatedFrames: htf,
      confirmed: true, signalTime: eventAt, eventAt, updatedAt: decision, confluence,
      weeklyContext: weekly && windows ? {
        high: weekly.high, low: weekly.low, origin: zone.frame, hours: weekly.hours,
        complete: weekly.fiveMinuteCount === weekly.hours * 12 && weekly.hours === windows.historyHours,
        higherFrames: visibleFrames, nextLevelPct,
        previousBreaks: weekly.previousBreaks?.filter((b) => b.direction === direction && b.at >= decision - weekly.hours * 3600
          && b.at + 4 * 300 <= decision && b.at < (zone.breakTime ?? Infinity) - 300).slice(-3),
        finalApproachATR: (() => {
          const prior = bars.at(-Math.max(2, Math.ceil(windows.finalMinutes * 60 / step) + 1))
          if (!prior || a <= 0) return null
          const side = zone.originalKind === 'high' ? 1 : -1
          return side * (price - prior.close - (zone.projection?.perSecond ?? 0) * (bars.at(-1)!.time - prior.time)) / a
        })(),
      } : undefined,
    }
    setup.scenario = scenario(setup, barriers, undefined, cfg.breakATR, seen)
    const result = grade(setup, policy)
    // Historical OHLCV can establish structure. Quote liquidity is only an
    // observed gate when live ticker data is supplied (or quote turnover is recorded).
    const volume = input.quoteVolume ?? null
    const reasons = readyReasons(result, policy, { volume, current: true })
    result.riskReasons = reasons
    if (isPreBreakout(result) && reasons.length === 0) result.status = 'READY'
    report.setups.push(result)
  }
  for (const { range, zone } of rangeBoundaries(bars, atr, frame, cfg, tickSize, input.earlyTracking ? price * 0.04 : 0, tickBuffer, contactAtr)) {
    const touches = zone.touchHistory?.valid ?? []
    const scored = attachHTF(withLevelQuality(zone, cfg, {
      touches: (1 - Math.exp(-zone.touches / cfg.model.levelQuality.touchScale)) * 100,
      reaction: touches.length ? (1 - Math.exp(-mean(touches.map((touch) => touch.reactionATR)) / cfg.model.levelQuality.reactionScaleATR)) * 100 : null,
      volume: zone.volumeRatio > 0 ? 100 * (1 - Math.exp(-zone.volumeRatio / cfg.model.levelQuality.volumeScale)) : null,
      geometry: touches.length ? 100 * (1 - mean(touches.map((touch) => touch.deviation))) : null,
      recency: 100 * (1 - (decision - zone.createdAt) / (step * cfg.model.lifecycle.activeBars + step)),
      duration: Math.min(100, range.bars / cfg.consolidationWindow * 100),
    }))
    boundaries.push([scored, 'range', range.score])
  }
  for (const trend of report.trends) {
    if ((trend.geometry ?? 0) < policy.minTrendGeometry) { rejectModel(`${frame}:trend:${trend.id}`, 'geometry'); continue }
    const kind = trend.kind, createdAt = trend.availableAt ?? trend.from
    const width = trend.width ?? 0
    if (!(width > 0)) { rejectModel(`${frame}:trend:${trend.id}`, 'invalid-level'); continue }
    const zone: Zone = {
      id: `${frame}:trend:${trend.id}`, price: trend.startPrice, low: trend.startPrice - width, high: trend.startPrice + width,
      kind, originalKind: kind, createdAt, anchorTime: trend.from,
      lastTouch: trend.touchTimes?.at(-1) ?? trend.from, touches: trend.touches, touchTimes: trend.touchTimes, touchHistory: trend.touchHistory,
      reactions: trend.touches, volumeRatio: 0, score: trend.score, status: 'APPROACHING', roleReversed: false,
      breakTime: null, confirmedAt: null, distancePct: 0, distanceATR: 0, frame,
      projection: { at: trend.from, perSecond: trend.slope / step,
        until: (input.earlyTracking ? trend.lastTouchConfirmedAt ?? createdAt : trend.to) + step * cfg.model.radar.projectionBars, geometry: trend.geometry ?? 0 },
    }
    const tracked = trackBoundary(zone, bars, atr, cfg, tickSize * tickBuffer)
    if (tracked.breakTime === null && decision > zone.projection!.until) {
      rejectModel(zone.id, 'projection-expired'); continue
    }
    const scored = attachHTF(withLevelQuality(tracked, cfg, {
      touches: (1 - Math.exp(-trend.touches / cfg.model.levelQuality.touchScale)) * 100,
      geometry: trend.geometry ?? null, reaction: trend.reaction ?? null, volume: trend.volumeQuality ?? null,
      recency: Math.max(0, 1 - (trend.ageBars ?? 0) / cfg.model.trendQuality.maxAge) * 100,
      duration: Math.min(100, (trend.to - trend.from) / step / cfg.model.levelQuality.durationBars * 100),
    }))
    boundaries.push([scored, 'trend'])
  }
  const barriers = [...boundaries.map(([zone]) => zone), ...higher.flatMap((item) => item.levels), ...(weekly?.levels ?? [])]
  for (const boundary of boundaries) add(...boundary)
  report.setups.sort((x, y) => (y.setupScore ?? 0) - (x.setupScore ?? 0))
  return report
}

export function analyzeMarket(input: AnalysisInput, cfg: AnalysisConfig = defaults): Report {
  const now = input.now ?? Date.now(), seconds = frameSeconds(input.frame)
  const closed = input.bars.filter((b) => (b.time + seconds) * 1000 <= now)
  const report = evaluate(input, closed, cfg)
  return annotateProvisional(report, input.bars, now, cfg)
}

export function annotateProvisional(report: Report, bars: Bar[], now: number, _cfg: AnalysisConfig = defaults): Report {
  const seconds = frameSeconds(report.frame)
  const forming = bars.at(-1)
  report = { ...report, provisional: [] }
  if (!forming || forming.time !== report.asOf + seconds || now / 1000 < forming.time
    || now / 1000 >= forming.time + seconds || report.issues.length || validateBars([forming], seconds).length) return report
  const previous = bars.at(-2)
  if (!previous) return report
  for (const setup of report.setups) {
    if (!isPreBreakout(setup)) continue
    const edge = edgeAt(setup.level, setup.direction, now / 1000)
    if (!crossedBoundary(setup.direction, previous.close, forming.close,
      edgeAt(setup.level, setup.direction, forming.time), edge)) continue
    if (!priceDrivesTrendCross(setup.level, setup.direction, previous.close, forming.close, forming.time, now / 1000, report.atr * _cfg.breakATR)) continue
    report.provisional.push({ ...setup, price: forming.close, confirmed: false, status: 'BREAKOUT',
      signalTime: now / 1000, eventAt: now / 1000, updatedAt: now / 1000, rvol: null, confirmationScore: undefined,
      confirmationFactors: undefined, level: { ...setup.level, breakMark: { at: now, from: forming.time * 1000, price: forming.close, source: 'quote' },
        ...distanceToBoundary(setup, forming.close, now / 1000) } })
  }
  return report
}

// Prefix replay is intentionally slower and isolated from live updates. Every
// decision receives only candles available at that timestamp, including HTF data.
export function replaySignals(input: AnalysisInput, cfg: AnalysisConfig = defaults) {
  const events: Setup[] = [], previous = new Map<string, string>(), lastRows = new Map<string, Setup>(), firstSeen = new Map<string, number>()
  const dayBars = Math.floor(86400 / frameSeconds(input.frame))
  const sums = [0], observations = [0]
  for (const bar of input.bars) {
    sums.push(sums.at(-1)! + (bar.quoteVolume ?? 0))
    observations.push(observations.at(-1)! + (bar.quoteVolume == null ? 0 : 1))
  }
  for (let i = cfg.minHistory; i <= input.bars.length; i++) {
    const bars = input.bars.slice(Math.max(0, i - cfg.history), i), now = (bars.at(-1)!.time + frameSeconds(input.frame)) * 1000
    const offset = i - dayBars
    const exactDay = dayBars > 0 && offset >= 0 && observations[i] - observations[offset] === dayBars
      && now / 1000 - input.bars[offset].time === 86400
    const quoteVolume = exactDay ? sums[i] - sums[offset] : undefined
    const report = analyzeMarket({ ...input, bars, now, quoteVolume }, cfg)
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
