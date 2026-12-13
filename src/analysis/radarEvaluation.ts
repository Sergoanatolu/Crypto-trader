import type { Bar } from '../levels.ts'
import { analysisConfig, frameSeconds, type AnalysisConfig } from './config.ts'
import { analyzeMarket } from './engine.ts'
import { minutePressure } from './weeklyPressure.ts'
import { applyHunter, edgeAt, hunterDefaults, isPreBreakout, type HunterPolicy } from './hunter.ts'
import { crossedInBars, episodeId, isWarning, PreBreakoutMonitor, priorImpulse, radarDefaults, type RadarPolicy } from './preBreakout.ts'
import type { AnalysisInput, ScanRow } from './types.ts'
import { betterDecision, summarizeDecisions, type RadarDecision } from './radarDiagnostics.ts'
import { defaultExecution, performanceMetrics, simulate, type Funding } from './backtest.ts'

export const horizons = [1, 3, 5, 10, 15, 30]
type Warning = { id: string; at: number; score: number; stage: string; direction: string; boundary: string; price: number; level: number }
type Reference = { id: string; direction: string; boundary: string; from: number; through: number; bar: number; row: ScanRow }
type Half = { from: number; through: number }
const minute = 60000

export function leadInterval(at: number, from: number, through: number) {
  return { minimum: (from - at) / minute, maximum: (through - at) / minute }
}
const rate = (n: number, total: number) => total ? n / total : null
const quantile = (values: number[], fraction: number) => values.length ? values.slice().sort((a, b) => a - b)[Math.floor((values.length - 1) * fraction)] : null

function success(event: Reference, minutes: Bar[], horizon: number) {
  const sign = event.row.direction === 'LONG' ? 1 : -1
  const target = event.row.price * event.row.volatilityPct / 100 * 2
  // Minute of crossing is omitted because the path before/after its first
  // crossing is unknown. A later bar hitting both outcomes fails conservatively.
  for (const bar of minutes.slice(event.bar + 1, event.bar + horizon)) {
    const start = edgeAt(event.row.level, event.row.direction, bar.time)
    const end = edgeAt(event.row.level, event.row.direction, bar.time + 60)
    const adverse = sign > 0 ? bar.low : bar.high
    const favorable = sign > 0 ? bar.high : bar.low
    const invalidation = sign > 0 ? Math.max(start, end) - (event.row.level.high - event.row.level.low)
      : Math.min(start, end) + (event.row.level.high - event.row.level.low)
    if (sign * (adverse - invalidation) <= 0) return false
    if (sign * (favorable - (sign > 0 ? Math.max(start, end) : Math.min(start, end))) >= target) return true
  }
  return horizon === 1 ? null : false
}

function measurements(warnings: Warning[], references: Reference[], minutes: Bar[], scope: Half) {
  const signals = warnings.filter((w) => w.at >= scope.from && w.at < scope.through)
  const events = references.filter((e) => e.from >= scope.from && e.through <= scope.through)
  const byId = new Map(references.map((event) => [event.id, event]))
  const pair = (w: Warning) => {
    const event = byId.get(w.id)
    return event ? leadInterval(w.at, event.from, event.through) : null
  }
  const lead = signals.map(pair).filter((item) => item !== null)
  const inTime = lead.filter((l) => l.minimum >= 1 && l.maximum <= 10)
  const intervals = [['0–1', 0, 1], ['1–5', 1, 5], ['5–10', 5, 10], ['10+', 10, Infinity]] as const
  return {
    warnings: signals.length, references: events.length, late: lead.filter((l) => l.maximum <= 0).length,
    signals: signals.map((warning) => {
      const cross = byId.get(warning.id)
      return { ...warning, firstCross: cross ? { from: cross.from, through: cross.through } : null,
        leadMinutes: pair(warning) }
    }),
    certainLead1to10: inTime.length, possibleLead1to10: lead.filter((l) => l.minimum <= 10 && l.maximum >= 1 && l.maximum > 0).length,
    leadMinutes: { minLower: quantile(lead.map((item) => item.minimum), 0), medianLower: quantile(lead.map((item) => item.minimum), 0.5),
      medianUpper: quantile(lead.map((item) => item.maximum), 0.5), p95Upper: quantile(lead.map((item) => item.maximum), 0.95),
      meanLower: lead.length ? lead.reduce((sum, value) => sum + value.minimum, 0) / lead.length : null,
      meanUpper: lead.length ? lead.reduce((sum, value) => sum + value.maximum, 0) / lead.length : null,
      distribution: Object.fromEntries(intervals.map(([label, min, max]) => [label,
        lead.filter((item) => item.minimum >= min && item.maximum <= max && item.minimum < max && item.maximum > 0).length])) },
    groups: signals.reduce<Record<string, number>>((counts, signal) => {
      const bucket = Math.min(90, Math.floor(signal.score / 10) * 10)
      for (const key of [signal.direction, signal.boundary, signal.stage, `score-${bucket}`]) counts[key] = (counts[key] ?? 0) + 1
      return counts
    }, {}),
    horizons: horizons.map((horizon) => {
      const duration = horizon * minute
      const eligible = signals.filter((w) => w.at + duration <= scope.through)
      const ambiguous = eligible.filter((w) => {
        const l = pair(w)
        return l && (l.minimum < 0 && l.maximum > 0 || l.minimum < horizon && l.maximum > horizon)
      })
      const matched = eligible.filter((w) => {
        const l = pair(w)
        return l && l.minimum >= 0 && l.maximum <= horizon && l.maximum > 0
      })
      const IDs = new Set(matched.map((item) => item.id))
      const possible = events.filter((e) => e.through + (horizon - 1) * minute <= scope.through)
      const successById = new Map(possible.map((e) => [e.id, success(e, minutes, horizon)]))
      const successful = possible.filter((e) => successById.get(e.id) === true)
      const foundSuccessful = successful.filter((e) => IDs.has(e.id)).length
      const unknownSuccess = matched.filter((w) => successById.get(w.id) == null).length
      return { horizon, evaluated: eligible.length, censored: signals.length - eligible.length, ambiguous: ambiguous.length,
        matched: matched.length, precision: rate(matched.length, eligible.length - ambiguous.length),
        crossingRecall: rate(events.filter((e) => IDs.has(e.id)).length, events.length),
        missedCrossings: events.filter((e) => !IDs.has(e.id)).length, successfulCrossings: horizon === 1 ? null : successful.length,
        successPrecision: horizon === 1 ? null : rate(foundSuccessful, eligible.length - ambiguous.length - unknownSuccess),
        successRecall: rate(foundSuccessful, successful.length), missedSuccessful: horizon === 1 ? null : successful.length - foundSuccessful }
    }),
  }
}

export function evaluateRadar(input: AnalysisInput, minutes: Bar[], cfg: AnalysisConfig = analysisConfig,
  hunter: HunterPolicy = hunterDefaults, policies: RadarPolicy[] = [radarDefaults, { ...radarDefaults, strict: false }],
  options?: { weeklyAt?: (at: number) => AnalysisInput['weekly']; from?: number; windows?: number[]; funding?: Funding[];
    activityAt?: (at: number) => Pick<ScanRow, 'change' | 'peakChange' | 'tradeCount' | 'gainerPct' | 'marketObservedAt' | 'quoteVolume'> | undefined }) {
  if (minutes.length < 2 || minutes.some((bar, index) => index > 0 && bar.time - minutes[index - 1].time !== 60)) {
    throw new Error('Continuous one-minute OHLCV is required')
  }
  const step = frameSeconds(input.frame), config = applyHunter(cfg, hunter)
  const references = new Map<string, Reference>(), excluded = new Set<string>()
  const watches = new Map<string, Warning>()
  const monitors = policies.map(() => new PreBreakoutMonitor())
  const diagnostics = policies.map(() => [new Map<string, RadarDecision>(), new Map<string, RadarDecision>()])
  const recentDecisions = new Map<string, RadarDecision[]>()
  const leadingDecisions = new Map<string, RadarDecision>()
  const warningSets = [new Map<string, Warning>(), ...policies.map(() => new Map<string, Warning>())]
  const paperEntries = warningSets.map(() => new Map<string, ScanRow>())
  const geometry = new Map<string, { direction: string; boundary: string }>()
  const quality: { at: number; setups: number; valid: number; revisions: number; directionChanges: number }[] = []
  const record = (version: number, row: ScanRow, at: number, score: number, stage: string, price = row.price) => {
    const id = episodeId(row)
    if (!warningSets[version].has(id)) {
      warningSets[version].set(id, { id, at, score, stage, direction: row.direction, boundary: row.boundaryType ?? 'horizontal', price,
        level: edgeAt(row.level, row.direction, at / 1000) })
      if (options?.windows) paperEntries[version].set(id, { ...row, price, updatedAt: at / 1000, status: 'READY' })
    }
  }
  const beforeActivation = new Set<string>()
  let base = 0, candidates: ScanRow[] = [], knownFrom = 0
  const through = (minutes.at(-1)!.time + 60) * 1000
  const firstEligible = Math.max(options?.from ?? 0, (input.bars[Math.ceil(86400 / step)]?.time ?? 0) * 1000)
  const splitAt = () => Math.ceil((Math.max(knownFrom, firstEligible) + (through - Math.max(knownFrom, firstEligible)) * 0.6) / minute) * minute
  let previous: { symbol: string; source: 'replay'; at: number; price: number } | undefined
  for (const [index, bar] of minutes.entries()) {
    const openAt = bar.time * 1000, at = openAt + minute
    const oldBase = base
    while (base < input.bars.length && input.bars[base].time + step <= bar.time) base++
    if (base >= config.minHistory && base !== oldBase) {
      const closed = input.bars.slice(Math.max(0, base - config.history), base)
      const cutoff = (closed.at(-1)!.time + step) * 1000
      const day = step > 86400 ? [] : input.bars.slice(Math.max(0, base - 86400 / step), base)
      const volume = day.length === 86400 / step && day.every((item) => item.quoteVolume != null)
        ? day.reduce((sum, item) => sum + item.quoteVolume!, 0) : undefined
      const weekly = options?.weeklyAt?.(cutoff / 1000)
      const makeRows = (earlyTracking: boolean) => {
        const report = analyzeMarket({ ...input, bars: closed, now: cutoff, quoteVolume: volume,
          weekly, earlyTracking, tickBuffer: earlyTracking ? radarDefaults.tickBuffer : 0 }, config)
        return report.setups.filter(isPreBreakout)
          .map((row): ScanRow => ({ ...row, checkedAt: cutoff, quoteVolume: volume ?? NaN, change: 0,
            tickSize: input.tickSize, freshUntil: cutoff + step * 1000 + minute, takerImbalance: report.takerImbalance,
            weeklyRequired: Boolean(options?.weeklyAt) }))
      }
      for (const row of makeRows(false)) if (row.status === 'READY') record(0, row, cutoff, row.setupScore ?? 0, 'READY')
      candidates = makeRows(true).filter((row) => {
        const id = episodeId(row)
        if (references.has(id) || excluded.has(id) || row.levelScore < hunter.minNearQuality) return false
        if (crossedInBars(row, closed, step)) { excluded.add(id); return false }
        if (!beforeActivation.has(id) && priorImpulse(row, closed, step, policies[0].limits)) beforeActivation.add(id)
        return true
      })
      if (options?.windows) {
        const sample = { at: cutoff, setups: candidates.length, valid: 0, revisions: 0, directionChanges: 0 }
        for (const row of candidates) {
          const zone = row.level, key = row.id
          const boundary = [zone.price, zone.low, zone.high, zone.projection?.at, zone.projection?.perSecond].join(':')
          const prior = geometry.get(key)
          sample.valid += Number((zone.evidence?.validContacts ?? 0) >= hunter.minTouches && zone.evidence?.geometryValid === true)
          sample.revisions += Number(Boolean(prior && prior.boundary !== boundary))
          sample.directionChanges += Number(Boolean(prior && prior.direction !== row.direction))
          geometry.set(key, { direction: row.direction, boundary })
        }
        quality.push(sample)
      }
      for (const [id, history] of recentDecisions) {
        if ((history.at(-1)?.at ?? 0) < openAt - 10 * minute) recentDecisions.delete(id)
      }
      knownFrom ||= cutoff
    }
    const event = { symbol: input.symbol, source: 'replay' as const, at, price: bar.close,
      wick: { time: openAt, high: bar.high, low: bar.low } }
    const activity = candidates.length ? options?.activityAt?.(at) : undefined
    for (const row of candidates) {
      const id = episodeId(row)
      if (references.has(id)) continue
      const crossing = crossedInBars(row, [bar], 60)
      if (crossing) {
        references.set(id, { id, row, direction: row.direction, boundary: row.boundaryType ?? 'horizontal',
          from: crossing.from, through: crossing.through, bar: index })
        for (const decision of recentDecisions.get(id) ?? []) {
          if (decision.at <= crossing.from - minute && decision.at >= crossing.through - 10 * minute
            && betterDecision(decision, leadingDecisions.get(id))) leadingDecisions.set(id, decision)
        }
        recentDecisions.delete(id)
        continue
      }
      const current = input.structureWindows && row.weeklyContext
        ? minutePressure(row, minutes.slice(Math.max(0, index - 179), index + 1), at / 1000, input.structureWindows, config) : row
      for (const [version, monitor] of monitors.entries()) {
        const model = activity && policies[version].selection.enabled ? { ...current, ...activity } : current
        const result = monitor.observe(model, event, previous, at, hunter, policies[version], !beforeActivation.has(id))
        if (version === 0 && row.weeklyContext && row.boundaryType === 'horizontal'
          && result?.observation.nearEligible && !watches.has(id) && at >= firstEligible && at < through) {
          watches.set(id, { id, at, score: result.observation.score, stage: 'NEAR LEVEL', direction: row.direction,
            boundary: row.boundaryType, price: bar.close, level: row.level.price })
        }
        if (result && at >= firstEligible && at < through) {
          const bucket = diagnostics[version][Number(at >= splitAt())]
          const choice: RadarDecision = { id, at, inWindow: Boolean(result.observation.inWindow), reasons: beforeActivation.has(id)
            ? result.observation.rejected.map((reason) => reason === 'stream-gap' ? 'prior-impulse' : reason) : result.observation.rejected,
            levelValid: result.observation.levelRejected?.length === 0,
            nearReasons: result.observation.nearRejected?.map((reason) => beforeActivation.has(id) && reason === 'stream-gap' ? 'prior-impulse' : reason),
            compressionReasons: result.observation.compressionRejected, legacyNear: result.observation.legacyNear }
          const old = bucket.get(id)
          if (betterDecision(choice, old)) bucket.set(id, choice)
          if (version === 0) {
            const history = recentDecisions.get(id) ?? []
            history.push(choice)
            while (history.length && history[0].at < at - 10 * minute) history.shift()
            recentDecisions.set(id, history)
          }
        }
        if (result?.visible && isWarning(result.observation.stage)) {
          record(version + 1, row, at, result.observation.score, result.observation.stage, bar.close)
        }
      }
    }
    previous = event
  }
  const start = Math.max(knownFrom, firstEligible)
  const middle = splitAt()
  const second = Math.ceil((middle + (through - middle) / 2) / minute) * minute
  const report = (warnings: Map<string, Warning>, from: number, through: number) =>
    measurements([...warnings.values()], [...references.values()], minutes, { from, through })
  const controlReferences = [...references.values()].filter((item) => item.from >= middle && item.through <= through)
  const successful = controlReferences.filter((item) => item.through + 9 * minute <= through && success(item, minutes, 10) === true)
  const breakoutAudit = options?.activityAt ? [...references.values()].filter((item) => item.from >= start
    && item.through + 9 * minute <= through && success(item, minutes, 10) === true).map((item) => {
    const decision = leadingDecisions.get(item.id)
    return { id: item.id, at: item.from, level: item.row.level.price, touches: item.row.level.touches,
      direction: item.direction, boundary: item.boundary, observed: decision?.at, reasons: decision?.reasons,
      activity: decision && options.activityAt?.(decision.at) }
  }) : undefined
  const beforeCross = (items: Reference[]) => {
    const decisions = items.flatMap((item) => leadingDecisions.get(item.id) ?? [])
    return { references: items.length, withoutDecision: items.length - decisions.length, filters: summarizeDecisions(decisions) }
  }
  return { from: start, split: middle, through, minutes: minutes.length,
    weeklyWatch: report(watches, start, through), breakoutAudit,
    settings: policies, diagnostics: diagnostics.map(([training, validation]) => ({ training: summarizeDecisions(training.values()), validation: summarizeDecisions(validation.values()) })),
    beforeCrossingValidation: { all: beforeCross(controlReferences), successful: beforeCross(successful) },
    versions: warningSets.map((warnings, version) => ({
      training: report(warnings, start, middle),
      validation: report(warnings, middle, through),
      windows: options?.windows?.map((days) => {
        const from = Math.max(start, through - days * 86400000)
        const window = report(warnings, from, through)
        const samples = quality.filter((item) => item.at >= from && item.at < through)
        const entries = [...paperEntries[version].values()].filter((row) => row.updatedAt * 1000 >= from)
        const execution = { ...defaultExecution, entryStatus: 'READY' }
        return { days, ...window,
          candidateQuality: samples.reduce((total, sample) => ({
            setups: total.setups + sample.setups, valid: total.valid + sample.valid, revisions: total.revisions + sample.revisions,
            directionChanges: total.directionChanges + sample.directionChanges,
          }), { setups: 0, valid: 0, revisions: 0, directionChanges: 0 }),
          paper: { ...performanceMetrics(simulate(entries, input.bars, execution, options?.funding), execution.initialEquity),
            feeBps: execution.feeBps, slippageBps: execution.slippageBps, fundingAvailable: options?.funding !== undefined } }
      }),
      walkForward: [{ trainThrough: middle, testThrough: second, scores: report(warnings, middle, second) },
        { trainThrough: second, testThrough: through, scores: report(warnings, second, through) }],
    })) }
}
