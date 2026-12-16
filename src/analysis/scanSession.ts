import { enrichSetup, type LiveFacts } from '../market/facts.ts'
import { activityOf, marketRejections } from './breakoutSelection.ts'
import { weeklyContacts } from './weeklyTests.ts'
import { analyzeMarket } from './engine.ts'
import { frameSeconds, higherFrame, type AnalysisConfig } from './config.ts'
import { KlineStreams, mergeBars, parseKline, runtimeConfig } from './runtime.ts'
import type { Bar } from '../levels.ts'
import type { Report, ScanMarket, ScanRow } from './types.ts'
import { SignalLedger, configHash, type RadarRecord, type SignalEvent, type SignalSnapshot } from './journal.ts'
import { measureOutcome, type SignalOutcome } from './outcomes.ts'
import { applyHunter, decodeHunter, breakoutCurrent, breakoutEventAt, dataCurrent, edgeAt, grade, isPreBreakout, type HunterPolicy } from './hunter.ts'
import { HotStreams, type PriceEvent } from './hotStreams.ts'
import { boundaryDistance, closedRadarStatus, crossedInBars, crossedInWick, episodeId, isWarning, lateEntry, monitorCadence, PreBreakoutMonitor, priorImpulse, scannerRadarDefaults, type RadarPolicy } from './preBreakout.ts'
import { summarizeDecisions, type RadarDecision, type RadarReason } from './radarDiagnostics.ts'
import { priceDrivesTrendCross, type MarketMark } from './breakoutEvidence.ts'
import { endedSignal, SignalStability, type SignalLock } from './signalStability.ts'
import { atrSeries, confirmedPivots } from './math.ts'
import { compressionContext, detectCompression, hasDirectionalSwings } from './formations.ts'
import { touchATRSeries } from './touches.ts'
import { levelRejections } from './qualityControl.ts'
import { runWeeklyHistory, type HistoryCoverage } from './weeklyHistory.ts'
import { minutePressure } from './weeklyPressure.ts'
import { forecastMotion } from './breakoutForecast.ts'
import { structureWindows, type StructureWindows, type WeeklyStructure } from './weeklyStructure.ts'
export type ScanCommand = {
  type: 'start'
  markets: ScanMarket[]
  frames: string[]
  favorites: string[]
  config: AnalysisConfig
  hunter?: HunterPolicy
  radar?: RadarPolicy
  structureWindows?: StructureWindows
  watched?: string[]
  journal?: { events: SignalEvent[]; snapshots: SignalSnapshot[]; outcomes: SignalOutcome[]; radar?: RadarRecord[]; stability?: SignalLock[] }
}
type Publish = (value: unknown) => void
type BindQuotes = (listener: (markets: ScanMarket[]) => void) => void
const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const abort = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(new DOMException('Aborted', 'AbortError')) }
  const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, ms)
  signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort()
})
const yieldToQuotes = () => new Promise<void>((resolve) => {
  const { port1, port2 } = new MessageChannel()
  port1.onmessage = () => { port1.close(); port2.close(); resolve() }
  port2.postMessage(null)
})
export async function runSession(command: ScanCommand, signal: AbortSignal, publish: Publish, liveMarkets = new Map(command.markets.map((m) => [m.symbol, m])), liveFacts = new Map<string, LiveFacts>(), bindQuotes?: BindQuotes) {
  const { frames, markets } = command
  const policy = decodeHunter(command.hunter)
  const radarPolicy = command.radar ?? scannerRadarDefaults
  const monitor = new PreBreakoutMonitor()
  const stability = new SignalStability(command.journal?.stability)
  for (const record of command.journal?.radar ?? []) {
    if (record.type === 'stage' && record.row.radar) monitor.restore(record.row.radar, record.observedAt + 86400000)
    if (record.crossing) monitor.cross(episodeId(record.row), record.crossing.through, record.crossing.from, record.observedAt + 86400000)
  }
  const cfg = applyHunter(command.config, policy)
  const contextFrames = (frame: string) => policy.higherFrames.filter((value) => frameSeconds(value) > frameSeconds(frame))
  const priorityContext = (frame: string) => contextFrames(frame).includes(higherFrame(frame)) ? higherFrame(frame) : contextFrames(frame)[0]
  const cache = new Map<string, { bars: Bar[]; at: number }>(), reports = new Map<string, { signature: string; report: Report }>()
  const inflight = new Map<string, Promise<Bar[]>>(), dirty = new Set<string>(), repair = new Set<string>()
  const previousRows = new Map<string, ScanRow[]>(), transitions = new Map<string, number>()
  const signalAges = new Map<string, { status: string; time: number; first: number }>()
  const jobs = markets.flatMap((market) => frames.map((frame) => ({ market, frame, key: `${market.symbol}:${frame}` })))
  const lookup = new Map(jobs.map((job) => [job.key, job])), favorites = new Set(command.favorites)
  const windows = command.structureWindows
  const weekly = new Map<string, WeeklyStructure>(), minuteUpdates = new Map<string, Bar[]>()
  const minuteModels = new WeakMap<ScanRow, { end: number; row: ScanRow }>()
  const pressureAt = (candidate: ScanRow, at: number) => {
    const recent = weekly.get(candidate.symbol)?.recentMinutes
    if (!windows || !recent || !candidate.weeklyContext || candidate.boundaryType !== 'horizontal') return candidate
    const end = Math.floor(at / 60) * 60
    const cached = minuteModels.get(candidate)
    if (cached?.end === end) return cached.row
    const row = minutePressure(candidate, recent, end, windows, cfg)
    if (recent.at(-1)?.time === end - 60) minuteModels.set(candidate, { end, row })
    return row
  }
  let historyCoverage: HistoryCoverage | undefined
  const keys = [...new Set([
    ...(windows ? markets.map(({ symbol }) => `${symbol}:1m`) : []),
    ...[...frames].sort((a, b) => frameSeconds(a) - frameSeconds(b)).flatMap((frame) => markets.map((m) => `${m.symbol}:${frame}`)),
    ...jobs.flatMap((j) => priorityContext(j.frame) ? [`${j.market.symbol}:${priorityContext(j.frame)}`] : []),
  ])]
  let reserved = 0, cooldown = 0, requests = 0, failures = 0, computeMs = 0, cycle = 0, completed = 0, connection = { connected: 0, total: 0, streams: 0, at: 0 }
  const started = Date.now(), coverage = new Map<string, number>()
  let activeHTTP = 0, dirtyBusy = false, processingLagMs = 0
  const closedAt = new Map<string, number>(), lagSamples: number[] = []
  let bootstrapMs: number | null = null, lastProgress = 0, contextReady = false, closedUpdates = 0
  const ledger = new SignalLedger(), snapshots = new Map<string, SignalSnapshot[]>(), milestones = new Map<string, number>()
  const prefix = `${runtimeConfig.version}:${configHash(cfg)}:`
  ledger.restore(command.journal?.events.filter((event) => event.snapshotId.startsWith(prefix) || event.snapshotId.startsWith('signal:')) ?? [])
  for (const snapshot of command.journal?.snapshots ?? []) {
    if (!snapshot.id.startsWith(prefix) && !snapshot.id.startsWith('signal:')) continue
    const row = snapshot.setup
    const key = `${row.symbol}:${row.frame}`
    if (!lookup.has(key)) continue
    signalAges.set(row.id, { status: row.status, time: row.signalTime, first: snapshot.detectedAt })
    if (started / 1000 - snapshot.detectedAt < 240 * 60 + frameSeconds(row.frame)) {
      const tracked = snapshots.get(key) ?? []
      if (tracked.length < 100) snapshots.set(key, [...tracked, snapshot])
    }
  }
  for (const snapshot of [...command.journal?.snapshots ?? []].reverse()) {
    const row = snapshot.setup as ScanRow
    const step = frameSeconds(row.frame)
    if (snapshot.id.startsWith('signal:') || !lookup.has(`${row.symbol}:${row.frame}`) || !Number.isFinite(row.quoteVolume)
      || started / 1000 - snapshot.detectedAt > (cfg.model.lifecycle.activeBars + 2) * step
      || !isWarning(row.status) && !row.level.breakMark) continue
    const closeAt = Math.floor(row.updatedAt / step) * step
    stability.accept(row, snapshot.detectedAt * 1000, cfg, closeAt, row.price, radarPolicy.tickBuffer)
  }
  for (const outcome of command.journal?.outcomes ?? []) {
    if (outcome.snapshotId.startsWith(prefix) || outcome.snapshotId.startsWith('signal:')) milestones.set(outcome.snapshotId, Math.max(outcome.milestone, milestones.get(outcome.snapshotId) ?? 0))
  }
  const watchlist = new Map<string, Map<string, ScanRow[]>>()
  const latestPrice = new Map<string, PriceEvent>()
  const priceHistory = new Map<string, PriceEvent[]>()
  const activeLive = new Map<string, Map<string, ScanRow>>()
  const failedLive = new Map<string, number>()
  const needsPriceSeed = new Set<string>()
  const hotSymbols = new Set<string>()
  const liveSamples: number[] = []
  const watchedRows = new Set<string>()
  const radarRows = new Map<string, Map<string, ScanRow>>()
  const checkedQuotes = new Map<string, number>()
  const tradeMarks = new Map<string, MarketMark>()
  for (const record of command.journal?.radar ?? []) {
    const mark = record.row.level.breakMark
    if (mark?.source === 'trade' && !tradeMarks.has(episodeId(record.row))) tradeMarks.set(episodeId(record.row), mark)
  }
  const formingWicks = new Map<string, PriceEvent>()
  const gapGuard = new Set<string>()
  const decisions = new Map<string, Map<string, RadarDecision>>()
  const decisionRows = (key: string) => {
    const rows = decisions.get(key) ?? new Map<string, RadarDecision>()
    decisions.set(key, rows)
    return rows
  }
  const reject = (key: string, row: ScanRow, at: number, reason: RadarReason) => {
    const id = episodeId(row), rows = decisionRows(key)
    const level = levelRejections(row, policy, at / 1000, radarPolicy.limits.freshContacts, radarPolicy.limits.trendTouches, radarPolicy.limits.widthATR)
    rows.set(id, { id, at, inWindow: rows.get(id)?.inWindow ?? false, reasons: [...new Set([reason, ...level])], modelUntil: row.freshUntil,
      levelValid: !level.length, nearReasons: [reason], invalidated: row.status === 'INVALIDATED' || row.status === 'FALSE_BREAKOUT' })
  }
  let diagnosticsAt = 0
  let diagnostics = summarizeDecisions([])
  const timing: { transport: number; processing: number }[] = []
  const emitAlerts = (rows: ScanRow[], now: number) => rows.filter((row) => {
    if (!['PRE_BREAKOUT', 'IMMINENT', 'BREAKOUT', 'CONFIRMED', 'RETEST', 'FALSE_BREAKOUT'].includes(row.status)) return false
    if (row.level.geometricCross || row.level.swept || row.level.touches < policy.minTouches) return false
    if (windows && (!row.weeklyContext?.complete || weeklyContacts(row.level, now / 1000, windows.historyHours).length < policy.minTouches)) return false
    if (['BREAKOUT', 'CONFIRMED', 'RETEST'].includes(row.status) && !breakoutCurrent(row, now)) return false
    const key = `${row.id}:${row.status}:${row.confirmed}`
    if (now - (transitions.get(key) ?? 0) < runtimeConfig.alertCooldownMs) return false
    transitions.set(key, now)
    return true
  })
  const emitRows = (symbol: string, frame: string, rows: ScanRow[], newRows: ScanRow[], provisional = false) => {
    const now = Date.now()
    const records = ledger.ingest(newRows, cfg, now, provisional)
    const ids = new Set(records.events.map((event) => event.decision.id))
    const journal = newRows.filter((row) => row.status === 'FALSE_BREAKOUT').map((row): RadarRecord => ({
      id: `${episodeId(row)}:false-breakout`, type: 'resolution', observedAt: now, row, policy: radarPolicy }))
    publish({ type: 'result', symbol, frame, rows, alerts: emitAlerts(newRows.filter((row) => ids.has(row.id)), now), records, radar: journal, outcomes: [] })
  }

  const mergedRows = (key: string, rows: ScanRow[]) => {
    const live = activeLive.get(key), radar = radarRows.get(key)
    return [...rows.flatMap((row) => {
      if (live?.has(row.id)) return []
      const fresh = radar?.get(row.id)
      if (fresh && isPreBreakout(row)) return [fresh]
      if (isPreBreakout(row) && monitor.hasCrossed(row)) return []
      return [row]
    }), ...(live?.values() ?? [])]
  }
  const receivePrice = (event: PriceEvent, onlyKey?: string) => {
    const now = Date.now()
    if (signal.aborted) return
    const active = watchlist.get(event.symbol)
    if (event.at < now - radarPolicy.ttlMs || event.at > now + 5000) {
      if (active && now - (latestPrice.get(event.symbol)?.at ?? 0) > radarPolicy.ttlMs) {
        for (const [key, rows] of active) for (const row of rows) reject(key, row, now, 'stale-quote')
      }
      return
    }
    if (!active?.size && event.at > (latestPrice.get(event.symbol)?.at ?? 0)) latestPrice.set(event.symbol, event)
    if (!active?.size) return
    const previous = latestPrice.get(event.symbol)
    const orderedTrade = previous?.source === 'trade' && event.source === 'trade' && event.at === previous.at
      && (event.sequence ?? 0) > (previous.sequence ?? 0)
    if (!onlyKey && previous && event.at <= previous.at && !orderedTrade && !event.wick) return
    const outOfOrder = Boolean(previous && event.at < previous.at)
    if (!outOfOrder && (!previous || event.at > previous.at || orderedTrade)) latestPrice.set(event.symbol, event)
    const seeding = needsPriceSeed.delete(event.symbol)
    const tape = priceHistory.get(event.symbol) ?? []
    if (seeding) tape.length = 0
    if (!outOfOrder && (!tape.length || event.at - tape.at(-1)!.at >= 5000)) {
      tape.push(event)
      if (tape.length > 24) tape.shift()
      priceHistory.set(event.symbol, tape)
    }
    const trend = tape.findLast((price) => event.at - price.at >= 60000 && event.at - price.at <= 120000)
      ?? tape.find((price) => event.at - price.at >= 5000 && event.at - price.at < 60000)
    for (const [key, candidates] of active) {
      if ((onlyKey && onlyKey !== key) || repair.has(key)) continue
      const live = activeLive.get(key) ?? new Map<string, ScanRow>()
      const radar = radarRows.get(key) ?? new Map<string, ScanRow>()
      const fired: ScanRow[] = []
      const warnings: ScanRow[] = [], journal: RadarRecord[] = []
      const invalidated: ScanRow[] = []
      let changed = false
      for (const candidate of candidates) {
        if (!dataCurrent(candidate, now)) { reject(key, candidate, now, 'stale-model'); continue }
        if (failedLive.has(candidate.id)) { reject(key, candidate, now, 'already-crossed'); continue }
        let lock = stability.match(candidate, event.at / 1000)
        if (lock && (endedSignal(lock) || lock.initial.id !== candidate.id)) continue
        if (lock && !seeding && !outOfOrder && stability.priceInvalidation(lock, event.price, event.at)) {
          radar.delete(candidate.id)
          const row = stability.lockedRow(lock, candidate)
          invalidated.push(row)
          live.set(row.id, row)
          changed = true
          continue
        }
        const d = boundaryDistance(candidate, event.price, event.at)
        if (outOfOrder && !crossedInWick(candidate, event, d.edge)) continue
        // Retire the provisional row on a return or a late impulse. The
        // original crossing remains in the ledger and the signal lock.
        const attempt = live.get(candidate.id)
        if (attempt?.status === 'BREAKOUT' && !outOfOrder && event.at > attempt.updatedAt * 1000
          && (d.difference >= 0 || lateEntry(candidate, d, radarPolicy))) {
          live.delete(candidate.id)
          changed = true
          continue
        }
        const old = radar.get(candidate.id)?.radar
        const id = episodeId(candidate)
        const cadenceFor = (distancePct: number, distanceATR: number) => Math.max(200,
          Math.min(monitorCadence(distancePct), distanceATR <= radarPolicy.limits.nearATR ? radarPolicy.ttlMs / 2 : Infinity))
        const cadence = cadenceFor(d.distancePct, d.distanceATR)
        if (monitor.hasCrossed(candidate) && (!lateEntry(candidate, d, radarPolicy) || live.get(candidate.id)?.status === 'LATE')
          || !onlyKey && !crossedInWick(candidate, event, d.edge) && d.distancePct >= 0 && now - (checkedQuotes.get(id) ?? 0) < cadence
          && !!old && cadenceFor(old.distancePct, old.distanceATR) <= cadence) continue
        checkedQuotes.set(id, now)
        const market = liveMarkets.get(event.symbol)
        const facts = liveFacts.get(event.symbol)
        const currentFacts = facts?.book && now - facts.book.receivedAt > 5000 ? { ...facts, book: undefined } : facts
        const contextual = enrichSetup(pressureAt(candidate, event.at / 1000), currentFacts, cfg, Math.min(event.at, now))
        const model: ScanRow = { ...candidate, ...contextual, ...(market && activityOf(market)) }
        const prior = !seeding && previous && (previous.at < event.at || orderedTrade) && event.at - previous.at <= radarPolicy.ttlMs ? previous : undefined
        const result = monitor.observe(model, event, prior, now, policy, radarPolicy, !seeding && !gapGuard.has(key) && !candidate.stabilityModelMissing, trend)
        if (!result) {
          if (event.at / 1000 > (candidate.level.projection?.until ?? Infinity)) reject(key, candidate, now, 'projection-expired')
          else if (!Number.isFinite(d.distanceATR)) reject(key, candidate, now, 'invalid-level')
          continue
        }
        const { observation, crossing, visible, first } = result
        const from = trend ?? prior
        const geometricCross = Boolean(crossing && model.level.projection && (!from || !priceDrivesTrendCross(
          model.level, model.direction, from.price, event.price, from.at / 1000, event.at / 1000, observation.buffer)))
        if (geometricCross) observation.rejected.push('trend-cross-motion')
        const breakMark: MarketMark | undefined = crossing && result.outside && !geometricCross
          ? { at: event.at, price: event.price, from: observation.crossingFrom, source: event.source === 'trade' ? 'trade' : 'quote' } : undefined
        if (breakMark?.source === 'trade') tradeMarks.set(id, breakMark)
        decisionRows(key).set(id, { id, at: now, reasons: observation.rejected, inWindow: Boolean(observation.inWindow),
          quoteUntil: Math.min(observation.validUntil, event.at + radarPolicy.ttlMs), modelUntil: candidate.freshUntil,
          levelValid: observation.levelRejected?.length === 0, nearReasons: observation.nearRejected,
          compressionReasons: observation.compressionRejected, legacyNear: observation.legacyNear })
        const status = observation.stage === 'CROSSED' ? 'BREAKOUT' : observation.stage
        let row: ScanRow = { ...model, status, radar: observation, livePrice: event.price, dataQuality: 'live',
          compressionScore: observation.factors.find((factor) => factor.name === 'compression')?.value ?? model.compressionScore,
          setupScore: observation.score, readinessFactors: observation.factors, rejected: observation.rejected,
          observedAt: now, checkedAt: now, priceSource: event.source, eventAt: event.at / 1000, signalTime: observation.firstAt / 1000,
          level: { ...model.level, breakMark, geometricCross, distancePct: observation.distancePct, distanceATR: observation.distanceATR } }
        const actualCross = !geometricCross && result.outside && crossing && observation.crossingFrom !== undefined
        const warning = visible && !seeding && isWarning(status)
        if ((actualCross || warning) && !lock) {
          const lastClosed = cache.get(key)?.bars.at(-1)
          lock = stability.accept(actualCross ? { ...row, confirmed: false } : row, now, cfg,
            lastClosed ? lastClosed.time + frameSeconds(row.frame) : candidate.updatedAt, lastClosed?.close ?? candidate.price, radarPolicy.tickBuffer)
          if (!lock || endedSignal(lock) || lock.initial.id !== row.id) continue
        }
        if (lock) {
          stability.quote(lock, row, event.at, now, !seeding && !outOfOrder && observation.crossedAt === undefined)
          if (actualCross || visible) row = stability.lockedRow(lock, row)
        }
        if (first && (visible || crossing || status === 'LATE')) {
          journal.push({ id: `${id}:${observation.stage}:stage`, type: 'stage', observedAt: now, row, policy: radarPolicy })
        }
        if (actualCross || !lock && !geometricCross && result.outside && status === 'LATE' && live.has(row.id)) {
          const attempt = { ...row, confirmed: false, rvol: null, confirmationScore: undefined, confirmationFactors: undefined, updatedAt: event.at / 1000 }
          fired.push(attempt)
          live.set(row.id, attempt)
        }
        if (visible && !seeding) {
          if (first && isWarning(status)) warnings.push(row)
          radar.set(row.id, row)
          changed = true
        } else if (radar.delete(row.id)) changed = true
      }
      if (!changed && !journal.length && !fired.length) continue
      radarRows.set(key, radar)
      if (live.size) activeLive.set(key, live)
      const received = event.receivedAt ?? now
      timing.push({ transport: received - (event.exchangeEventAt ?? event.at), processing: now - received })
      if (timing.length > 1024) timing.shift()
      liveSamples.push(now - event.at)
      if (liveSamples.length > 1024) liveSamples.shift()
      const records = ledger.ingest([...fired, ...warnings, ...invalidated], cfg, now, true)
      publish({ type: 'result', symbol: event.symbol, frame: lookup.get(key)!.frame,
        rows: mergedRows(key, previousRows.get(key) ?? []), alerts: emitAlerts([...fired, ...warnings], now),
        records, radar: journal, outcomes: [], stability: stability.drain() })
    }
  }
  bindQuotes?.((updates) => {
    for (const market of updates) {
      if (market.price && market.exchangeAt && market.observedAt) receivePrice({ symbol: market.symbol, price: market.price,
        at: market.exchangeAt, receivedAt: market.observedAt, source: 'ticker' })
    }
  })
  const hot = new HotStreams(markets.map((market) => market.symbol), receivePrice, (symbols) => {
    for (const symbol of symbols) {
      latestPrice.delete(symbol)
      needsPriceSeed.add(symbol)
      for (const [key, candidates] of watchlist.get(symbol) ?? []) {
        for (const row of candidates) reject(key, row, Date.now(), 'stream-gap')
        if (!radarRows.delete(key)) continue
        publish({ type: 'result', symbol, frame: lookup.get(key)!.frame, rows: mergedRows(key, previousRows.get(key) ?? []),
          alerts: [], records: { snapshots: [], events: [] }, outcomes: [] })
      }
    }
  })
  const refreshHot = () => {
    hotSymbols.clear()
    watchedRows.clear()
    for (const id of command.watched ?? []) watchedRows.add(id)
    for (const [symbol, entries] of watchlist) {
      const latest = latestPrice.get(symbol)
      if ([...entries.values()].some((rows) => rows.some((row) => dataCurrent(row, Date.now()) && !monitor.hasCrossed(row)
        && (watchedRows.has(row.id) || boundaryDistance(row, latest?.price ?? row.price, Date.now()).distancePct <= Math.max(0.5, policy.distancePct / 2))))) hotSymbols.add(symbol)
    }
    hot.sync(hotSymbols)
  }
  const hotTimer = setInterval(refreshHot, 500)
  const markRepair = (key: string) => {
    repair.add(key)
    coverage.delete(key)
    reports.delete(key)
    activeLive.delete(key)
    radarRows.delete(key)
    formingWicks.delete(key)
    gapGuard.add(key)
    for (const row of watchlist.get(lookup.get(key)?.market.symbol ?? '')?.get(key) ?? []) reject(key, row, Date.now(), 'stream-gap')
    const job = lookup.get(key)
    const rows = previousRows.get(key)
    if (job && rows?.length) {
      needsPriceSeed.add(job.market.symbol)
      watchlist.get(job.market.symbol)?.delete(key)
      publish({ type: 'result', symbol: job.market.symbol, frame: job.frame,
        rows: rows.map((row) => ({ ...row, dataQuality: 'repairing', freshUntil: 0 })), alerts: [],
        records: { snapshots: [], events: [] }, outcomes: [] })
    }
  }
  const streams = new KlineStreams(keys, (key, bar, closed, eventAt) => {
    if (signal.aborted) return
    if (!closed) {
      if (lookup.has(key) && eventAt !== undefined) {
        const observed: PriceEvent = { symbol: key.split(':')[0], price: bar.close, at: eventAt, receivedAt: Date.now(), source: 'base',
          wick: { time: bar.time * 1000, high: bar.high, low: bar.low } }
        formingWicks.set(key, observed)
        if (!repair.has(key)) gapGuard.delete(key)
        receivePrice(observed, key)
      }
      return
    }
    const [symbol, frame] = key.split(':')
    if (windows && frame === '1m') {
      const pending = minuteUpdates.get(symbol) ?? []
      pending.push(bar)
      if (pending.length > 60) pending.shift()
      minuteUpdates.set(symbol, pending)
      const snapshot = weekly.get(symbol)
      if (snapshot?.recentMinutes) snapshot.recentMinutes = mergeBars(snapshot.recentMinutes, [bar], '1m', 180).bars
    }
    if (!cache.has(key) && !lookup.has(key)) return
    closedAt.set(key, Date.now())
    const existing = cache.get(key)
    if (!existing) return
    const merged = mergeBars(existing.bars, [bar], key.split(':')[1], cfg.history)
    cache.set(key, { bars: merged.bars, at: Date.now() })
    if (merged.gap) markRepair(key)
    if (lookup.has(key)) dirty.add(key)
    // A new HTF close affects its dependent lower-timeframe scores too.
    for (const lower of frames) if (contextFrames(lower).includes(frame)) dirty.add(`${symbol}:${lower}`)
  }, (state) => { for (const key of state.repairKeys ?? []) if (cache.has(key)) markRepair(key); connection = state; publish({ type: 'connection', ...state }) })
  streams.start()
  const request = async (query: string): Promise<Bar[]> => {
    while (activeHTTP >= runtimeConfig.concurrency) await wait(10, signal)
    signal.throwIfAborted(); activeHTTP++
    try {
      const slot = Math.max(Date.now(), reserved + cfg.requestSpacingMs, cooldown); reserved = slot
      await wait(Math.max(0, slot - Date.now()), signal)
      while (Date.now() < cooldown) await wait(cooldown - Date.now(), signal)
      requests++
      const response = await fetch(`https://fapi.binance.com/fapi/v1/klines?${query}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) })
      const weight = Number(response.headers.get('X-MBX-USED-WEIGHT-1M'))
      if (weight >= 1800) { cooldown = Math.max(cooldown, Math.ceil(Date.now() / 60000) * 60000 + 1000); publish({ type: 'cooldown', until: cooldown }) }
      if ([429, 418].includes(response.status)) {
        const header = response.headers.get('Retry-After'), seconds = header === null ? NaN : Number(header)
        cooldown = Date.now() + Math.max(60000, Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header ?? '') - Date.now() || 300000)
        publish({ type: 'cooldown', until: cooldown }); throw new Error(`Binance ${response.status}; cooldown`)
      }
      if (!response.ok) throw new Error(`Binance HTTP ${response.status}`)
      const raw: unknown = await response.json()
      if (!Array.isArray(raw)) throw new Error('Invalid OHLCV response')
      return raw.map(parseKline)
    } finally { activeHTTP-- }
  }
  const priority = new Set(markets.filter((m) => (['LONG', 'SHORT'] as const).some((direction) =>
    !marketRejections({ ...activityOf(m), direction }, started, policy.minVolume, radarPolicy.selection).length)).map((m) => m.symbol))
  if (windows) void runWeeklyHistory([...markets].sort((a, b) => Number(favorites.has(b.symbol)) - Number(favorites.has(a.symbol))
    || Number(priority.has(b.symbol)) - Number(priority.has(a.symbol))
    || b.quoteVolume - a.quoteVolume), cfg, windows.historyHours, signal, (symbol, from, end) =>
    request(`symbol=${symbol}&interval=1m&startTime=${from * 1000}&endTime=${end * 1000 - 1}&limit=${(end - from) / 60}`),
  (symbol) => {
    const pending = minuteUpdates.get(symbol) ?? []
    minuteUpdates.delete(symbol)
    const recent = cache.get(`${symbol}:1m`)?.bars ?? []
    return [...recent, ...pending]
  }, (symbol, snapshot) => {
    const previous = weekly.get(symbol)
    if (snapshot) {
      if (snapshot.recentMinutes) snapshot.recentMinutes = mergeBars(snapshot.recentMinutes,
        [...(previous?.recentMinutes ?? []), ...(minuteUpdates.get(symbol) ?? [])].filter((bar) => bar.time >= snapshot.at), '1m', 180).bars
      weekly.set(symbol, snapshot)
    }
    else weekly.delete(symbol)
    if (snapshot?.at !== previous?.at) for (const frame of frames) dirty.add(`${symbol}:${frame}`)
  }, (state) => { historyCoverage = state }).catch((error) => {
    if (!signal.aborted) publish({ type: 'error', message: `IndexedDB: ${String(error)}` })
  })
  const load = (symbol: string, frame: string): Promise<Bar[]> => {
    const key = `${symbol}:${frame}`, existing = cache.get(key), at = Date.now(), seconds = frameSeconds(frame)
    const healthy = existing && existing.bars.at(-1)!.time >= Math.floor(at / (seconds * 1000)) * seconds - seconds && at - (streams.receivedAt.get(key) ?? 0) < 30000
    if (existing && !repair.has(key) && (healthy || Math.floor(existing.at / (seconds * 1000)) === Math.floor(at / (seconds * 1000)))) return Promise.resolve(existing.bars)
    const active = inflight.get(key); if (active) return active
    const task = (async () => {
      const missing = existing && !repair.has(key) ? Math.ceil((Date.now() / 1000 - existing.bars.at(-1)!.time) / seconds) + 2 : cfg.history
      const requestedAt = Date.now()
      const parsed = await request(`symbol=${symbol}&interval=${frame.toLowerCase()}&limit=${Math.min(499, Math.max(3, missing))}`)
      // A closed delta can arrive while REST is in flight. Keep the later observation.
      const latest = cache.get(key)
      const incoming = parsed.filter((bar) => (bar.time + seconds) * 1000 <= requestedAt)
      if (!incoming.length && !existing) throw new Error('No closed OHLCV')
      const merged = mergeBars(existing?.bars ?? [], latest !== existing ? mergeBars(incoming, latest?.bars.slice(-1) ?? [], frame, cfg.history).bars : incoming, frame, cfg.history)
      if (merged.gap) throw new Error('OHLCV gaps remain after repair')
      cache.set(key, { bars: merged.bars, at: Date.now() }); repair.delete(key)
      return merged.bars
    })().finally(() => inflight.delete(key))
    inflight.set(key, task); return task
  }
  const process = async ({ market, frame, key }: typeof jobs[number]) => {
    if (signal.aborted) return
    try {
      const bars = await load(market.symbol, frame)
      if (signal.aborted) return
      const higherSeries = contextFrames(frame).flatMap((tf) => {
        const contextKey = `${market.symbol}:${tf}`, value = cache.get(contextKey)
        return value && !repair.has(contextKey) ? [{ frame: tf, bars: value.bars }] : []
      })
      const fingerprint = (b?: Bar) => b ? `${b.time}:${b.open}:${b.high}:${b.low}:${b.close}:${b.volume}` : ''
      const history = weekly.get(market.symbol)
      const signature = `${fingerprint(bars.at(-1))}:${higherSeries.map((series) => fingerprint(series.bars.at(-1))).join(':')}:${bars[0]?.time}:${history?.at ?? ''}`
      const cached = reports.get(key), at = performance.now()
      const received = closedAt.get(key)
      if (received !== undefined) {
        closedAt.delete(key)
        closedUpdates++
        processingLagMs = Date.now() - received
        lagSamples.push(processingLagMs)
        if (lagSamples.length > 1024) lagSamples.shift()
      }
      const currentMarket = liveMarkets.get(market.symbol) ?? market
      const now = Date.now()
      const last = bars.at(-1)!
      const freshUntil = (last.time + frameSeconds(frame) * 2) * 1000 + 15000
      const current = !repair.has(key) && now <= freshUntil
      const reusable = cached?.signature === signature
      const report = reusable ? cached.report : analyzeMarket({
        symbol: market.symbol, frame, bars, higherSeries, tickSize: market.tickSize, hunterPolicy: policy,
        earlyTracking: true, includeLevels: true, tickBuffer: radarPolicy.tickBuffer, weekly: history, structureWindows: windows ?? structureWindows,
      }, cfg)
      computeMs += performance.now() - at
      if (!report.issues.length && current) coverage.set(key, freshUntil)
      else coverage.delete(key)
      reports.set(key, { signature, report })
      let rows: ScanRow[] = []
      for (const setup of report.setups) {
        if (setup.level.touches < policy.minTouches) continue
        if (isPreBreakout(setup) && failedLive.has(setup.id)) continue
        const contextual = enrichSetup(setup, liveFacts.get(market.symbol), cfg, setup.updatedAt * 1000)
        const enriched = grade(contextual, policy)
        const status = closedRadarStatus(enriched, radarPolicy)
        const previous = signalAges.get(enriched.id)
        const transition = previous?.status !== status
        const eventAt = enriched.eventAt ?? enriched.updatedAt
        const row: ScanRow = { ...enriched, status, firstCrossAt: monitor.crossingAt(enriched),
          confirmationScore: status === 'LATE' ? undefined : enriched.confirmationScore,
          confirmationFactors: status === 'LATE' ? undefined : enriched.confirmationFactors,
          hunterPolicy: policy, tickSize: market.tickSize, takerImbalance: report.takerImbalance, weeklyRequired: Boolean(windows),
          ...activityOf(currentMarket),
          firstDetectedAt: previous?.first ?? now / 1000, checkedAt: now, observedAt: now, eventAt,
          signalTime: transition ? eventAt : previous.time, freshUntil, dataQuality: current ? 'closed' : 'repairing' }
        if (current) row.forecastMotion = forecastMotion(row, bars, last.time + frameSeconds(frame))
        const earlier = tradeMarks.get(episodeId(row))
        if (earlier && row.level.breakMark && earlier.at <= row.level.breakMark.at && earlier.at >= row.level.createdAt * 1000) {
          row.level = { ...row.level, breakMark: earlier }
        }
        if (['BREAKOUT', 'CONFIRMED', 'RETEST', 'LATE'].includes(status)) {
          const actual = breakoutEventAt(row)
          if (actual !== undefined) row.signalTime = actual / 1000
        }
        if (transition) signalAges.set(row.id, { status, first: row.firstDetectedAt!, time: row.signalTime })
        rows.push(stability.version(row, last.time + frameSeconds(frame)))
      }
      const previous = previousRows.get(key) ?? []
      // When the same trade crosses a range and its tested horizontal
      // boundary, lock the horizontal model before its overlapping aliases.
      rows.sort((a, b) => Number(b.boundaryType === 'horizontal') - Number(a.boundaryType === 'horizontal'))
      // Do not ship identical closed rows on every global pass. A readiness or
      // data-quality transition still publishes even if the candle is unchanged.
      if (reusable && !stability.entries(key, now).length && previous.length === rows.length && rows.every((row, index) => previous[index]?.id === row.id
        && previous[index]?.status === row.status && previous[index]?.dataQuality === row.dataQuality && previous[index]?.levelScore === row.levelScore)) return
      const watch = watchlist.get(market.symbol) ?? new Map<string, ScanRow[]>()
      const step = frameSeconds(frame)
      const boundaryRows = new Map<SignalLock, ScanRow>()
      const uniqueRows = rows.filter((row) => {
        const lock = stability.match(row, last.time + step)
        if (!lock) return true
        if (!boundaryRows.has(lock) || row.id === lock.initial.id) boundaryRows.set(lock, row)
        return false
      })
      const locks = stability.entries(key, now)
      if (locks.length) {
        const atr = atrSeries(bars, cfg.atrPeriod)
        const hasPreparing = locks.some((lock) => lock.boundary.breakTime === null && !endedSignal(lock))
        const pivots = hasPreparing ? confirmedPivots(bars, atr, cfg) : []
        const context = hasPreparing ? compressionContext(bars, atr, pivots, cfg) : null
        const contactAtr = hasPreparing ? touchATRSeries(bars, cfg.touchATRPeriod) : atr
        for (const lock of locks) {
          const matching = boundaryRows.get(lock)
          if (current && !report.issues.length) stability.refreshTouches(lock, bars, contactAtr, cfg, matching?.weeklyContext ? matching.level : undefined)
          const structure = matching && context && lock.boundary.breakTime === null
            ? matching.weeklyContext && matching.boundaryType === 'horizontal'
              ? pressureAt({ ...matching, level: lock.boundary }, last.time + step).structure ?? null
              : detectCompression(bars, atr, pivots, lock.boundary, cfg, context) : null
          const structurallyValid = hasDirectionalSwings(structure, lock.initial.direction, atr.at(-1) ?? 0, lock.initial.tickSize)
            && (structure?.evidence?.pullbacks.length ?? 0) >= 2
          if (current && !report.issues.length) stability.closed(lock, bars, atr, structurallyValid)
          if (lock.boundary.breakTime !== null) monitor.cross(episodeId(lock.initial), lock.boundary.breakTime * 1000, lock.boundary.breakMark?.from, lock.expires * 1000 + 86400000)
          if (endedSignal(lock) && now - lock.current.at > step * 2000) continue
          const base = matching ?? lock.initial
          let pinned = stability.lockedRow(lock, { ...base, price: last.close, updatedAt: last.time + step,
            checkedAt: now, observedAt: now, freshUntil, eventAt: lock.current.at / 1000,
            levelScore: lock.boundary.score,
            confirmed: lock.current.confirmed, dataQuality: current ? 'closed' : 'repairing', radar: undefined,
            stabilityModelMissing: !matching })
          if (!endedSignal(lock) && isPreBreakout(pinned)) {
            const d = boundaryDistance(pinned, last.close, (last.time + step) * 1000)
            pinned = { ...pinned, status: 'WATCHING', level: { ...pinned.level, distancePct: d.distancePct, distanceATR: d.distanceATR },
              structure }
          } else if (!endedSignal(lock) && lock.current.confirmed) {
            pinned = grade({ ...pinned, level: { ...pinned.level, status: pinned.status } }, policy)
            stability.recordScore(lock, pinned, (last.time + step) * 1000)
          }
          uniqueRows.push(pinned)
        }
      }
      rows = uniqueRows.flatMap((row) => {
        if (row.signalId || !current || row.level.geometricCross || !breakoutCurrent(row, now)
          || !['BREAKOUT', 'CONFIRMED', 'RETEST', 'LATE'].includes(row.status) || row.levelScore < policy.minNearQuality) return [row]
        const lock = stability.accept(row, now, cfg, last.time + step, last.close, radarPolicy.tickBuffer)
        return lock && lock.initial.id === row.id ? [stability.lockedRow(lock, row)] : []
      })
      const radarJournal: RadarRecord[] = []
      const historicalCross = (row: ScanRow, crossing: NonNullable<RadarRecord['crossing']>) => {
        const id = episodeId(row)
        if (!monitor.hasCrossed(row) && crossing.through >= started) {
          radarJournal.push({ id: `${id}:crossing:ohlc`, type: 'crossing', observedAt: now, row, crossing, policy: radarPolicy })
        }
        monitor.cross(id, crossing.through, crossing.from, freshUntil + 86400000)
      }
      const observed = decisionRows(key)
      const existingIds = new Set(rows.map(episodeId))
      for (const { id, reason, levelValid } of report.modelRejections ?? []) {
        existingIds.add(id)
        observed.set(id, { id, at: now, inWindow: false, reasons: [reason], nearReasons: [reason], modelUntil: freshUntil,
          levelValid: levelValid ?? false, invalidated: reason === 'invalid-level' })
      }
      for (const id of observed.keys()) if (!existingIds.has(id)) observed.delete(id)
      const candidates = rows.filter((row) => {
        if (!current) { reject(key, row, now, 'stale-model'); return false }
        if (row.status === 'INVALIDATED' || row.status === 'FALSE_BREAKOUT') { reject(key, row, now, 'invalid-level'); return false }
        if (row.levelScore < policy.minNearQuality) { reject(key, row, now, 'level-quality'); return false }
        if (!isPreBreakout(row)) {
          if (row.level.breakTime !== null && !monitor.hasCrossed(row)) {
            const crossing = crossedInBars(row, bars.slice(Math.max(0, Math.floor((row.level.createdAt - bars[0].time) / step))), step)
            if (crossing) historicalCross(row, crossing)
          }
          reject(key, row, now, row.level.geometricCross ? 'trend-cross-motion' : row.level.breakTime !== null ? 'already-crossed' : 'invalid-level')
          return false
        }
        if (monitor.requiresHistory(row)) {
          const retained = radarRows.get(key)?.get(row.id)?.radar
          const from = retained ? Math.floor(retained.exchangeEventAt / 1000 / step) * step : row.level.createdAt
          const start = Math.max(0, Math.floor((from - bars[0].time) / step))
          const anchor = Math.max(0, Math.floor((row.level.anchorTime - bars[0].time) / step))
          const impulse = !row.signalId && !retained && priorImpulse(row, bars.slice(anchor), step, radarPolicy.limits)
          const crossed = impulse || crossedInBars(row, bars.slice(start), step)
          if (crossed) historicalCross(row, crossed)
          if (impulse) { reject(key, row, now, 'prior-impulse'); return false }
          const wick = formingWicks.get(key)
          if (wick && wick.at >= row.updatedAt * 1000 && crossedInWick(row, wick, edgeAt(row.level, row.direction, wick.at / 1000))) {
            historicalCross(row, { through: wick.at, from: wick.wick?.time })
          }
        }
        if (monitor.hasCrossed(row)) {
          if (!observed.get(episodeId(row))?.reasons.includes('prior-impulse')) reject(key, row, now, 'already-crossed')
          return false
        }
        if (!observed.has(episodeId(row))) reject(key, row, now, 'no-quote')
        return true
      })
      radarRows.delete(key)
      if (candidates.length) watch.set(key, candidates)
      else watch.delete(key)
      if (watch.size) watchlist.set(market.symbol, watch)
      else watchlist.delete(market.symbol)
      const live = activeLive.get(key)
      if (live) for (const [id, attempted] of live) {
        if ((last.time + frameSeconds(frame)) * 1000 < attempted.updatedAt * 1000) continue
        live.delete(id)
        if (attempted.signalId) continue
        const resolved = rows.find((row) => row.id === id)
        if (current && resolved && isPreBreakout(resolved)) {
          const edge = edgeAt(attempted.level, attempted.direction, now / 1000)
          if (attempted.direction === 'LONG' ? resolved.price <= edge : resolved.price >= edge) {
            failedLive.set(id, now + cfg.history * frameSeconds(frame) * 1000)
            const index = rows.findIndex((row) => row.id === id)
            rows.splice(index, 1)
            watch.set(key, (watch.get(key) ?? []).filter((row) => row.id !== id))
            emitRows(market.symbol, frame, rows, [{ ...attempted, status: 'FALSE_BREAKOUT',
              observedAt: now, eventAt: last.time + frameSeconds(frame), updatedAt: last.time + frameSeconds(frame) }], true)
          }
        }
      }
      if (live && !live.size) activeLive.delete(key)
      const ids = new Set(rows.filter((r) => r.confirmed).map((r) => r.id))
      const invalidated = report.issues.length ? [] : (previousRows.get(key) ?? []).filter((r) => !r.signalId && r.confirmed && r.status !== 'INVALIDATED' && !ids.has(r.id)).map((r): ScanRow => ({ ...r, status: 'INVALIDATED', updatedAt: Date.now() / 1000, checkedAt: Date.now() }))
      previousRows.set(key, rows)
      const journalRows = current ? [...rows.filter((row) => (row.confirmed && !isPreBreakout(row) || row.signalId && row.status === 'INVALIDATED') && row.levelScore >= policy.minNearQuality), ...invalidated] : []
      const records = ledger.ingest(journalRows, cfg, now, true)
      const journalIds = new Set(records.events.map((event) => event.decision.id))
      const alerts = emitAlerts(journalRows.filter((row) => journalIds.has(row.id) && (
        cycle > 0 || (row.eventAt ?? 0) * 1000 >= started
      )), now)
      const tracked = [...(snapshots.get(key) ?? []), ...records.snapshots]
        .filter((snapshot) => now / 1000 - snapshot.detectedAt < 240 * 60 + frameSeconds(frame)).slice(-100)
      snapshots.set(key, tracked)
      const outcomes = tracked.map((snapshot) => measureOutcome(snapshot, bars)).filter((outcome) => {
        if (!outcome.milestone || (milestones.get(outcome.snapshotId) ?? 0) >= outcome.milestone) return false
        milestones.set(outcome.snapshotId, outcome.milestone)
        return true
      })
      publish({ type: 'result', symbol: market.symbol, frame, rows: mergedRows(key, rows), alerts, records, radar: radarJournal, outcomes, issues: report.issues, stability: stability.drain() })
      const recent = latestPrice.get(market.symbol)
      if (recent && recent.at >= (last.time + step) * 1000) receivePrice(recent, key)
    } catch (error) {
      if (signal.aborted) return
      failures++; publish({ type: 'error', symbol: market.symbol, frame, message: String(error) })
      await wait(Math.max(0, cooldown - Date.now(), Math.min(30000, 1000 * 2 ** Math.min(5, failures % 6))), signal)
    }
  }
  const progress = (job?: typeof jobs[number], force = false) => {
    const at = Date.now()
    if (!force && at - lastProgress < 100) return
    lastProgress = at
    const sorted = [...lagSamples].sort((a, b) => a - b)
    const live = [...liveSamples].sort((a, b) => a - b)
    const transport = timing.map((sample) => sample.transport).sort((a, b) => a - b)
    const processing = timing.map((sample) => sample.processing).sort((a, b) => a - b)
    const percentiles = (values: number[]) => [0.5, 0.95, 0.99].map((p) => values[Math.floor(values.length * p)] ?? null)
    const ready = new Set<string>()
    if (force || at - diagnosticsAt >= 1500) {
      diagnostics = summarizeDecisions([...decisions.values()].flatMap((rows) => [...rows.values()]), at)
      diagnosticsAt = at
    }
    let staleModels = repair.size
    for (const [key, until] of coverage) {
      if (until >= at) ready.add(lookup.get(key)!.market.symbol)
      else staleModels++
    }
    publish({ type: 'progress', completed, total: jobs.length, failed: failures, cycle, at,
      symbol: job?.market.symbol ?? '', frame: job?.frame ?? '', requests, computeMs, elapsedMs: at - started,
      coveredPairs: ready.size, staleModels, totalPairs: markets.length, streamConnected: connection.connected,
      streamTotal: connection.total, cacheEntries: cache.size, processingLagMs, activeHTTP, bootstrapMs, closedUpdates, contextReady, watchCount: watchlist.size, hotCount: hotSymbols.size, hotLagP95: live[Math.floor(live.length * 0.95)],
      lagP50: sorted[Math.floor(sorted.length * 0.5)], lagP95: sorted[Math.floor(sorted.length * 0.95)], queue: dirty.size,
      radarDiagnostics: diagnostics, historyCoverage, radarTiming: { transport: percentiles(transport), processing: percentiles(processing), count: timing.length,
        skew: transport.filter((ms) => ms < 0).length } })
  }
  const drain = setInterval(() => {
    if (dirtyBusy || signal.aborted) return
    const keys = [...dirty].filter((key) => lookup.has(key) && cache.has(key)).sort((a, b) => Number(hotSymbols.has(lookup.get(b)!.market.symbol)) - Number(hotSymbols.has(lookup.get(a)!.market.symbol))).slice(0, 60)
    if (!keys.length) return
    keys.forEach((key) => dirty.delete(key)); dirtyBusy = true
    void (async () => {
      let slice = performance.now()
      for (const key of keys) {
        await process(lookup.get(key)!)
        if (performance.now() - slice >= 8) { await yieldToQuotes(); signal.throwIfAborted(); slice = performance.now() }
      }
      progress()
    })().catch((e) => { if (!signal.aborted) publish({ type: 'error', message: String(e) }) }).finally(() => { dirtyBusy = false })
  }, 100)
  try {
    while (!signal.aborted) {
      completed = 0
      // Every job is visited once per round; priority cannot starve the tail.
      const ordered = [...jobs].sort((a, b) => Number(favorites.has(b.market.symbol)) - Number(favorites.has(a.market.symbol)) || (reports.get(b.key)?.report.setups[0]?.breakoutScore ?? 0) - (reports.get(a.key)?.report.setups[0]?.breakoutScore ?? 0))
      let cursor = 0
      await Promise.all(Array.from({ length: runtimeConfig.concurrency }, async () => {
        let slice = performance.now()
        while (cursor < ordered.length && !signal.aborted) {
          const job = ordered[cursor++]
          await process(job); completed++; progress(job)
          if (performance.now() - slice >= 8) { await yieldToQuotes(); signal.throwIfAborted(); slice = performance.now() }
        }
      }))
      publish({ type: 'cycle', cycle: cycle + 1, at: Date.now() })
      bootstrapMs ??= Date.now() - started
      progress(undefined, true)
      // Only candidates with a visible setup need a separate HTF REST bootstrap.
      // Existing HTF scan jobs already populate the same cache.
      const htfJobs = ordered.filter(({ key }) => cycle === 0
        ? reports.get(key)?.report.setups.some((row) => row.levelScore >= policy.minNearQuality && row.level.distancePct <= policy.distancePct * 2)
        : watchlist.get(lookup.get(key)!.market.symbol)?.has(key))
        .flatMap((job) => (cycle === 0 ? [priorityContext(job.frame)].filter(Boolean) : contextFrames(job.frame)).map((tf) => ({ job, tf })))
      let htfCursor = 0
      await Promise.all(Array.from({ length: runtimeConfig.concurrency }, async () => {
        while (htfCursor < htfJobs.length && !signal.aborted) {
          const { job, tf: htf } = htfJobs[htfCursor++]
          try {
            const previous = cache.get(`${job.market.symbol}:${htf}`)?.bars
            const next = await load(job.market.symbol, htf)
            if (next !== previous) dirty.add(job.key)
          } catch (error) {
            if (!signal.aborted) publish({ type: 'error', symbol: job.market.symbol, frame: htf, message: String(error) })
          }
        }
      }))
      contextReady = true
      const until = Date.now() + cfg.cyclePauseMs
      while (Date.now() < until && !signal.aborted) {
        progress(); await wait(250, signal)
      }
      if (signalAges.size > 20000) {
        const active = new Set([...previousRows.values()].flatMap((rows) => rows.map((row) => row.id)))
        for (const id of signalAges.keys()) if (!active.has(id)) { signalAges.delete(id); transitions.delete(id) }
      }
      if (milestones.size > 20000) {
        const active = new Set([...snapshots.values()].flatMap((rows) => rows.map((row) => row.id)))
        for (const id of milestones.keys()) if (!active.has(id)) milestones.delete(id)
      }
      if (transitions.size > 20000) for (const [id, at] of transitions) if (Date.now() - at > runtimeConfig.alertCooldownMs) transitions.delete(id)
      for (const [id, expiry] of failedLive) if (expiry <= Date.now()) failedLive.delete(id)
      while (failedLive.size > 40000) failedLive.delete(failedLive.keys().next().value!)
      monitor.prune(Date.now())
      for (const [id, time] of checkedQuotes) if (Date.now() - time > 180000) checkedQuotes.delete(id)
      for (const [id, mark] of tradeMarks) if (Date.now() - mark.at > 86400000) tradeMarks.delete(id)
      cycle++
    }
  } finally { clearInterval(drain); clearInterval(hotTimer); hot.stop(); streams.stop(); cache.clear() }
}
